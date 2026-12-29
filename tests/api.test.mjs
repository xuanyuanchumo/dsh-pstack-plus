import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PstackApi, formatApiError } from '../dist/app/api-handler.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { createPaths } from '../dist/app/paths.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { RoleService } from '../dist/app/role-service.js'
import { WorkflowService } from '../dist/app/workflow-service.js'

async function makeApi(over = {}) {
  const root = await mkdtemp(join(tmpdir(), 'psp-api-'))
  const clock = new FakeClock()
  const files = new NodeFilePort()
  const paths = createPaths(root)
  let raw = over.settings ?? {}
  const settings = () => normalizeSettings(raw).settings
  const obs = new ObservabilityService({ files, clock, paths, settings, hostVersion: '0.3.0-test' })
  const port = {
    available: () => true,
    policy: async () => ({ defaultRoute: { provider: 'anthropic', model: 'claude-a' } }),
    providers: async () => [{ id: 'anthropic', name: 'Anthropic' }],
    models: async () => [{ id: 'claude-a', vendor: 'anthropic' }],
    detail: async () => ({ efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', vendor: 'anthropic' }),
  }
  const catalog = new ModelCatalogService(port, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  const calls = { flush: 0, prune: 0, recordError: [], repair: 0 }
  const skills = {
    listForUi: () => ({ skills: [{ name: 'setup-pstack', available: true, modelInvocable: true }], compiledHash: 'h', error: null }),
    detailForUi: async (name) => (name === 'setup-pstack' ? { name, body: '# hi' } : null),
  }
  const scripts = {
    listJobs: (n) => [{ jobId: 'j1', status: 'running', scriptId: 'decision-log' }].slice(0, n),
    describe: () => [{ id: 'decision-log' }, { id: 'watch-pr' }],
    pruneScratch: async () => {
      calls.prune += 1
      return 3
    },
  }
  const doctor = { run: async () => ({ overall: 'ok', checks: [] }) }
  const observability = {
    snapshot: () => ({ uptimeMs: 1 }),
    recentLogs: () => [{ msg: 'log' }],
    recentErrors: () => [{ code: 'X' }],
    countersSnapshot: () => ({ 'delegate.started': 2 }),
    recordError: (...a) => {
      calls.recordError.push(a)
    },
    flush: async () => {
      calls.flush += 1
    },
  }
  const host = {
    version: '0.3.0-rc.5',
    nodeVersion: '24',
    presetsRegistered: ['general'],
    storage: paths.base,
    mode: 'ok',
    capabilities: { tools: true, skills: true },
    ...over.host,
  }
  const api = new PstackApi({
    roles,
    catalog,
    skills,
    workflow,
    scripts,
    doctor,
    observability,
    settings,
    host,
    pluginRoot: root,
    ...over.deps,
  })
  await obs.init()
  return {
    api,
    root,
    clock,
    files,
    paths,
    roles,
    workflow,
    catalog,
    settings,
    calls,
    skills,
    scripts,
    host,
    setSettings: (next) => {
      raw = next
    },
    cleanup: async () => {
      try {
        await workflow.dispose()
      } catch {}
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('api GET endpoints: summary, roles, catalog, skills, doctor, metrics, workflow, settings', async () => {
  const a = await makeApi()
  try {
    const summary = await a.api.handle({ method: 'GET', path: '/summary' })
    assert.equal(summary.status, 200)
    assert.equal(summary.envelope.ok, true)
    const d = summary.envelope.data
    assert.equal(d.plugin.id, 'dsh-pstack-plus')
    assert.equal(d.plugin.license, 'MIT')
    assert.equal(d.plugin.repository.url, 'https://github.com/xuanyuanchumo/dsh-pstack-plus')
    assert.equal(d.plugin.repository.releasesUrl, 'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases')
    assert.equal(d.plugin.repository.issuesUrl, 'https://github.com/xuanyuanchumo/dsh-pstack-plus/issues')
    assert.equal(
      d.plugin.repository.releaseTarballUrl,
      'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz',
    )
    assert.equal(d.roles.total, 9)
    assert.equal(d.catalog.ok, true)
    assert.equal(d.skills.total, 1)
    assert.equal(d.scripts.activeJobs, 1)
    assert.deepEqual(d.presets.registered, ['general'])
    assert.equal(d.host.capabilities.tools, true)

    const roles = await a.api.handle({ method: 'GET', path: '/roles', query: { budget: 'small', session_id: 's1' } })
    assert.equal(roles.status, 200)
    assert.equal(roles.envelope.data.sessionId, 's1')
    assert.equal(roles.envelope.data.resolved.budget, 'small')
    assert.equal(roles.envelope.data.schema.panelMax, 5)
    assert.equal((await a.api.handle({ method: 'GET', path: '/roles', query: { budget: 'huge' } })).status, 400)

    const cat = await a.api.handle({ method: 'GET', path: '/catalog', query: { refresh: '1' } })
    assert.equal(cat.status, 200)
    assert.equal(cat.envelope.ok, true)
    const sk = await a.api.handle({ method: 'GET', path: '/skills' })
    assert.equal(sk.envelope.data.enabled, true)
    assert.equal((await a.api.handle({ method: 'GET', path: '/skills/setup-pstack' })).envelope.data.name, 'setup-pstack')
    const missing = await a.api.handle({ method: 'GET', path: '/skills/nope' })
    assert.equal(missing.status, 400)
    assert.equal(missing.envelope.error.code, 'PSTACK_SKILL_NOT_FOUND')
    const badEnc = await a.api.handle({ method: 'GET', path: '/skills/%E0%A4%A' })
    assert.equal(badEnc.status, 400)
    assert.equal(badEnc.envelope.error.code, 'PSTACK_ARG_INVALID')

    assert.equal((await a.api.handle({ method: 'GET', path: '/doctor' })).envelope.data.overall, 'ok')
    const metrics = await a.api.handle({ method: 'GET', path: '/metrics' })
    assert.equal(metrics.status, 200)
    assert.equal(a.calls.flush, 1)
    assert.equal(metrics.envelope.data.jobs.length, 1)
    assert.equal((await a.api.handle({ method: 'GET', path: '/workflow' })).status, 400)
    const wf = await a.api.handle({ method: 'GET', path: '/workflow', query: { session_id: 'sess_1' } })
    assert.equal(wf.status, 200)
    const st = await a.api.handle({ method: 'GET', path: '/settings' })
    assert.equal(st.envelope.data.apiBase, '/api/pstack-plus')
    assert.equal(st.envelope.data.pluginId, 'dsh-pstack-plus')
    const unk = await a.api.handle({ method: 'GET', path: '/nope' })
    assert.equal(unk.status, 400)
    assert.equal(unk.envelope.error.code, 'PSTACK_ARG_INVALID')
    assert.ok(formatApiError(unk.envelope).includes('PSTACK_ARG_INVALID'))
    assert.equal(formatApiError({ ok: true }), '')
  } finally {
    await a.cleanup()
  }
})

test('api mutations: roles CAS, reset, budget, mode, repair, cleanup, validation', async () => {
  const a = await makeApi()
  try {
    // 初始 revision
    const r0 = (await a.api.handle({ method: 'GET', path: '/roles' })).envelope.data.revision
    // 非法 expectedRevision 不能绕过 CAS
    const badRev = await a.api.handle({
      method: 'PUT',
      path: '/roles',
      body: { budget: 'large', roles: {}, expectedRevision: 'NOT-A-REV' },
    })
    assert.equal(badRev.status, 400)
    assert.equal(badRev.envelope.error.code, 'PSTACK_ARG_INVALID')
    const badBody = await a.api.handle({ method: 'PUT', path: '/roles', body: [] })
    assert.equal(badBody.status, 400)
    assert.equal((await a.api.handle({ method: 'PUT', path: '/roles', body: { budget: 'z', roles: {} } })).status, 400)
    assert.equal((await a.api.handle({ method: 'PUT', path: '/roles', body: { budget: 'large', roles: { 'bug-fix': 'x' } } })).status, 400)

    const saved = await a.api.handle({
      method: 'PUT',
      path: '/roles',
      body: {
        budget: 'medium',
        roles: { 'bug-fix': [{ provider: 'anthropic', model: 'claude-a', effort: 'high' }] },
        expectedRevision: r0,
      },
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.envelope))
    assert.equal(saved.envelope.data.doc.budget, 'medium')
    const r1 = saved.envelope.revision
    assert.equal(typeof r1, 'string')
    assert.equal(saved.envelope.data.revision, r1)

    const conflict = await a.api.handle({
      method: 'PUT',
      path: '/roles',
      body: { budget: 'small', roles: {}, expectedRevision: r0 },
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.envelope.error.code, 'PSTACK_CFG_CONFLICT')
    assert.ok(conflict.envelope.error.correlationId)

    const noop = await a.api.handle({
      method: 'PUT',
      path: '/roles',
      body: {
        budget: 'medium',
        roles: { 'bug-fix': [{ provider: 'anthropic', model: 'claude-a', effort: 'high' }] },
        expectedRevision: r1,
      },
    })
    assert.equal(noop.status, 200)
    assert.equal(noop.envelope.data.note, '没有变化')

    assert.equal((await a.api.handle({ method: 'POST', path: '/roles/reset', body: { expectedRevision: 'bad' } })).status, 400)
    assert.equal((await a.api.handle({ method: 'POST', path: '/roles/reset', body: [] })).status, 400)
    const reset = await a.api.handle({
      method: 'POST',
      path: '/roles/reset',
      body: { role: 'bug-fix', expectedRevision: noop.envelope.revision },
    })
    assert.equal(reset.status, 200)
    assert.equal(reset.envelope.data.doc.roles['bug-fix'], undefined)

    assert.equal((await a.api.handle({ method: 'POST', path: '/roles/budget', body: { budget: 'huge' } })).status, 400)
    const budget = await a.api.handle({
      method: 'POST',
      path: '/roles/budget',
      body: { budget: 'small', expectedRevision: reset.envelope.revision },
    })
    assert.equal(budget.status, 200)
    assert.equal(budget.envelope.data.doc.budget, 'small')

    assert.equal((await a.api.handle({ method: 'POST', path: '/mode', body: { sessionId: 'bad id!', mode: 'on' } })).status, 400)
    assert.equal((await a.api.handle({ method: 'POST', path: '/mode', body: { sessionId: 's1', mode: 'weird' } })).status, 400)
    const on = await a.api.handle({ method: 'POST', path: '/mode', body: { sessionId: 's1', mode: 'on' } })
    assert.equal(on.status, 200)
    assert.equal(on.envelope.data.mode, 'on')
    const compact = await a.api.handle({ method: 'POST', path: '/mode', body: { sessionId: 's1', mode: 'compact' } })
    assert.equal(compact.status, 200)
    assert.equal(compact.envelope.data.state.mode, 'on')
    const off = await a.api.handle({ method: 'POST', path: '/mode', body: { sessionId: 's1', mode: 'off' } })
    assert.equal(off.status, 200)
    assert.equal(off.envelope.data.mode, 'off')

    const repair = await a.api.handle({ method: 'POST', path: '/doctor/repair', body: {} })
    assert.equal(repair.status, 200)
    const cleanup = await a.api.handle({ method: 'POST', path: '/maintenance/cleanup', body: {} })
    assert.equal(cleanup.status, 200)
    assert.equal(cleanup.envelope.data.scratchRemoved, 3)
    assert.equal(a.calls.prune, 1)

    assert.equal((await a.api.handle({ method: 'POST', path: '/unknown', body: {} })).status, 400)
    assert.equal((await a.api.handle({ method: 'DELETE', path: '/roles' })).status, 400)
    // 错误信封带 details（容量/验证详情）
    const invalidRole = await a.api.handle({
      method: 'PUT',
      path: '/roles',
      body: {
        budget: 'large',
        roles: {
          'swarm workers': [
            { provider: 'a', model: 'b' },
            { provider: 'a', model: 'c' },
          ],
        },
      },
    })
    assert.equal(invalidRole.status, 400)
    assert.equal(invalidRole.envelope.error.code, 'PSTACK_CFG_INVALID')
  } finally {
    await a.cleanup()
  }
})

test('api: thrown error mapped to PSTACK_INTERNAL and recorded', async () => {
  let throwOnce = true
  const flakySkills = {
    listForUi: () => {
      if (throwOnce) {
        throwOnce = false
        throw new Error('boom internal')
      }
      return { skills: [], compiledHash: 'h', error: null }
    },
    detailForUi: async () => null,
  }
  const a = await makeApi({ deps: { skills: flakySkills }, host: { mode: 'readonly', reason: 'permission' } })
  try {
    const r = await a.api.handle({ method: 'GET', path: '/skills' })
    assert.equal(r.status, 500)
    assert.equal(r.envelope.error.code, 'PSTACK_INTERNAL')
    assert.ok(r.envelope.error.correlationId)
    assert.equal(a.calls.recordError.length, 1)
    assert.equal(a.calls.recordError[0][0], 'PSTACK_INTERNAL')
    const sum = await a.api.handle({ method: 'GET', path: '/summary' })
    assert.equal(sum.status, 200)
    assert.equal(sum.envelope.data.mode.overall, 'readonly')
    assert.equal(sum.envelope.data.mode.reason, 'permission')
  } finally {
    await a.cleanup()
  }
})
