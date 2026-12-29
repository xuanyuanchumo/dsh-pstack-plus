import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings, defaultSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { RoleService } from '../dist/app/role-service.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { CONFIG_SCHEMA_VERSION } from '../dist/shared/constants.js'

async function tmp(prefix = 'psp-') {
  return mkdtemp(join(tmpdir(), prefix))
}
function makeStack(root, settingsRaw = {}, catalogPort) {
  const clock = new FakeClock()
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const settings = () => normalizeSettings(settingsRaw).settings
  const obs = new ObservabilityService({ files, clock, paths, settings: settings, hostVersion: 'test' })
  const port = catalogPort ?? {
    available: () => true,
    policy: async () => ({ defaultRoute: { provider: 'anthropic', model: 'claude-a' } }),
    providers: async () => [{ id: 'anthropic', name: 'Anthropic' }],
    models: async () => [
      { id: 'claude-a', vendor: 'anthropic' },
      { id: 'claude-plain', vendor: 'anthropic' },
    ],
    detail: async (_p, m) =>
      m === 'claude-a'
        ? { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', vendor: 'anthropic', contextWindow: 1000 }
        : { efforts: [], vendor: 'anthropic' },
  }
  const catalog = new ModelCatalogService(port, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  return { root, clock, files, paths, settings, obs, port, catalog, roles, workflow }
}

test('settings: defaults, invalid values fallback/clamp and warnings', () => {
  const d = defaultSettings()
  assert.equal(d.skillsEnabled, true)
  assert.equal(d.workflow.firstTurns, 6)
  assert.equal(d.scripts.timeoutMs, 120000)
  const n = normalizeSettings({
    skills: { enabled: 'yes', rank: 99999 },
    delegate: { maxActivePerParent: 100, maxDepth: -3, defaultAgentPreset: 'evil' },
    workflow: { defaultMode: 'weird', firstTurns: 0, intervalTurns: 'abc' },
    scripts: { timeoutMs: 99999999, allow: ['watch-pr', 'watch-pr'], cwdRoots: [] },
    logLevel: 'verbose',
    ui: { enabled: false },
  })
  assert.equal(n.settings.skillsEnabled, true)
  assert.equal(n.settings.skillsRank, 10000)
  assert.equal(n.settings.delegate.maxActivePerParent, 16)
  assert.equal(n.settings.delegate.maxDepth, 0)
  assert.equal(n.settings.delegate.defaultAgentPreset, 'general')
  assert.equal(n.settings.workflow.defaultMode, 'off')
  assert.equal(n.settings.workflow.firstTurns, 1)
  assert.equal(n.settings.workflow.intervalTurns, 4)
  assert.equal(n.settings.scripts.timeoutMs, 600000)
  assert.deepEqual(n.settings.scripts.allow, ['watch-pr'])
  assert.equal(n.settings.uiEnabled, false)
  assert.equal(n.settings.logLevel, 'info')
  assert.ok(n.warnings.length >= 6)
  assert.equal(normalizeSettings('not-object').warnings.length, 1)
  assert.equal(normalizeSettings(null).warnings.length, 1)
})

test('role store: default load, set_roles CAS, budget, saveDraft explicit clear, reset, backup', async () => {
  const t = await tmp()
  const s = makeStack(t)
  try {
    await s.obs.init()
    const loaded = await s.roles.load()
    assert.equal(loaded.source, 'default')
    assert.equal(loaded.doc.budget, 'large')
    const r0 = loaded.revision

    const set1 = await s.roles.setup(
      {
        intent: {
          action: 'set_roles',
          budget: 'medium',
          roles: {
            'feature, refactoring': [{ provider: 'anthropic', model: 'claude-a', effort: 'high' }],
            'swarm workers': ['inherit-parent'],
          },
        },
        expectedRevision: r0,
      },
      'ui',
    )
    assert.equal(set1.ok, true)
    assert.equal(set1.value.revision.length > 0, true)
    const r1 = set1.value.revision
    assert.equal(set1.value.doc.budget, 'medium')

    const conflict = await s.roles.setup({ intent: { action: 'set_budget', budget: 'small' }, expectedRevision: r0 }, 'ui')
    assert.equal(conflict.ok, false)
    assert.equal(conflict.code, 'PSTACK_CFG_CONFLICT')

    const budget = await s.roles.mutate({ action: 'set_budget', budget: 'small' }, { actor: 'tool', expectedRevision: r1 })
    assert.equal(budget.ok, true)
    assert.equal(budget.value.doc.budget, 'small')
    assert.deepEqual(budget.value.changed, ['budget'])

    const draft = await s.roles.saveDraft(
      { budget: 'large', roles: { 'bug-fix': [{ provider: 'anthropic', model: 'claude-a' }] } },
      budget.value.revision,
      'ui',
    )
    assert.equal(draft.ok, true)
    assert.equal(draft.value.doc.roles['bug-fix'].entries.length, 1)
    assert.equal(draft.value.doc.roles['feature, refactoring'], undefined, '未出现在草稿的既有角色应被清除')
    assert.equal(draft.value.doc.budget, 'large')

    const files = await readdir(s.paths.backupsDir)
    assert.ok(files.length >= 1 && files.length <= 3, `backups=${files.join(',')}`)
    assert.ok((await s.files.stat(s.paths.modelsBak))?.isFile)

    const badRole = await s.roles.mutate(
      {
        action: 'set_roles',
        roles: {
          'swarm workers': [
            { provider: 'a', model: 'b' },
            { provider: 'a', model: 'c' },
          ],
        },
      },
      { actor: 'ui' },
    )
    assert.equal(badRole.ok, false)
    assert.equal(badRole.code, 'PSTACK_CFG_INVALID')

    const resetRole = await s.roles.mutate({ action: 'reset', role: 'bug-fix' }, { actor: 'ui' })
    assert.equal(resetRole.ok, true)
    assert.equal(resetRole.value.doc.roles['bug-fix'], undefined)

    const preview = await s.roles.previewIntent({ action: 'set_roles', budget: 'small', roles: { 'perf-issue': ['auto'] } })
    assert.equal(preview.ok, true)
    assert.ok(preview.value.drift.some((d) => d.includes('budget')))
    assert.equal((await s.files.stat(s.paths.models)).isFile, true)

    const resetAll = await s.roles.mutate({ action: 'reset' }, { actor: 'command' })
    assert.equal(resetAll.ok, true)
    assert.deepEqual(resetAll.value.doc.roles, {})
    assert.equal(resetAll.value.doc.budget, 'large')
    const note = await s.roles.mutate({ action: 'set_budget', budget: 'large' }, { actor: 'ui' })
    assert.equal(note.ok, true)
    assert.equal(note.value.changed.length, 0)
    assert.equal(note.value.note, '没有变化')
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('role store: corrupt quarantine + backup recovery, unsupported version readonly, repair', async () => {
  const t = await tmp()
  const s = makeStack(t)
  try {
    await s.obs.init()
    // 生成一份合法配置与备份
    const ok1 = await s.roles.mutate({ action: 'set_roles', budget: 'medium', roles: { 'bug-fix': ['inherit-parent'] } }, { actor: 'ui' })
    assert.equal(ok1.ok, true)
    const ok2 = await s.roles.mutate({ action: 'set_budget', budget: 'small' }, { actor: 'ui' })
    assert.equal(ok2.ok, true)
    assert.ok((await s.files.stat(s.paths.modelsBak))?.isFile, '第二次写入后应生成 models.json.bak')
    // 损坏 models.json → 隔离 + 从 .bak 恢复
    await writeFile(s.paths.models, '{ broken json', 'utf8')
    s.roles.invalidateCacheForTest()
    const rec = await s.roles.load()
    assert.equal(rec.source, 'backup')
    assert.ok(rec.corrupt)
    assert.equal(rec.doc.budget, 'medium')
    const q = await readdir(s.paths.quarantineDir)
    assert.ok(q.some((n) => n.startsWith('models.')))
    // 校验恢复后的文件可解析
    assert.equal(JSON.parse(await readFile(s.paths.models, 'utf8')).schemaVersion, CONFIG_SCHEMA_VERSION)

    // 高版本只读
    await writeFile(s.paths.models, JSON.stringify({ schemaVersion: 99, budget: 'large', roles: {} }), 'utf8')
    s.roles.invalidateCacheForTest()
    const ro = await s.roles.load()
    assert.equal(ro.readOnly, true)
    assert.equal(ro.source, 'file')
    const blocked = await s.roles.mutate({ action: 'set_budget', budget: 'small' }, { actor: 'ui' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'PSTACK_CFG_VERSION')

    // 恢复合法文件后损坏且无备份 → recovered，repair 写回默认
    await writeFile(
      s.paths.models,
      JSON.stringify({ schemaVersion: 2, budget: 'small', roles: { 'bug-fix': { entries: ['inherit-parent'] } } }),
      'utf8',
    )
    await rm(s.paths.modelsBak, { force: true })
    await writeFile(s.paths.models, '{"schemaVersion":2,"budget":"nope"}', 'utf8')
    s.roles.invalidateCacheForTest()
    const broken = await s.roles.load()
    assert.equal(broken.source, 'recovered')
    assert.equal(broken.doc.budget, 'large')
    const rep = await s.roles.mutate({ action: 'repair' }, { actor: 'ui' })
    assert.equal(rep.ok, true)
    assert.ok(rep.value.note && (rep.value.note.includes('重置') || rep.value.note.includes('默认')))
    assert.equal(JSON.parse(await readFile(s.paths.models, 'utf8')).schemaVersion, 2)
    const rep2 = await s.roles.mutate({ action: 'repair' }, { actor: 'ui' })
    assert.equal(rep2.ok, true)
    assert.equal(rep2.value.changed.length, 0)
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('role service: resolve routing, degraded catalog fallback, resolveAll shape', async () => {
  const t = await tmp()
  let catalogDown = false
  const port = {
    available: () => true,
    policy: async () => ({ allowedRoutes: undefined, defaultRoute: { provider: 'anthropic', model: 'claude-a' } }),
    providers: async () => {
      if (catalogDown) throw new Error('llm service down')
      return [{ id: 'anthropic', name: 'Anthropic' }]
    },
    models: async () => [{ id: 'claude-a', vendor: 'anthropic' }],
    detail: async () => ({ efforts: ['low', 'medium', 'high', 'xhigh'], vendor: 'anthropic' }),
  }
  const s = makeStack(t, { workflow: { defaultMode: 'on' } }, port)
  try {
    await s.obs.init()
    await s.roles.mutate(
      {
        action: 'set_roles',
        budget: 'medium',
        roles: {
          'bug-fix': [{ provider: 'anthropic', model: 'claude-a', effort: 'xhigh' }],
          'arena runners': [{ provider: 'anthropic', model: 'claude-a' }, 'inherit-parent'],
        },
      },
      { actor: 'ui' },
    )
    const pick = await s.roles.resolve('bug-fix')
    assert.equal(pick.ok, true)
    assert.equal(pick.value.effectiveSummary, 'anthropic/claude-a @high')
    const panel1 = await s.roles.resolve('arena runners', { panelIndex: 1 })
    assert.equal(panel1.ok, true)
    assert.equal(panel1.value.picked.kind, 'inherit')
    const oob = await s.roles.resolve('arena runners', { panelIndex: 5 })
    assert.equal(oob.ok, false)
    assert.equal(oob.code, 'PSTACK_ARG_INVALID')
    const argsPick = await s.roles.resolve('bug-fix', { argsRoute: { provider: 'anthropic', model: 'claude-a', effort: 'low' } })
    assert.equal(argsPick.ok, true)
    assert.equal(argsPick.value.effectiveSummary, 'anthropic/claude-a @low')
    const all = await s.roles.resolveAll()
    assert.equal(all.roles.length, 9)
    assert.equal(all.catalogOk, true)
    assert.equal(all.roles.find((r) => r.role === 'bug-fix').via, 'file')
    catalogDown = true
    s.catalog.invalidate()
    const down = await s.roles.resolve('bug-fix')
    assert.equal(down.ok, true)
    assert.equal(down.value.picked.kind, 'inherit')
    assert.equal(down.value.resolution.degraded, true)
    const allDown = await s.roles.resolveAll()
    assert.equal(allDown.catalogOk, false)
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})
