import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { RoleService } from '../dist/app/role-service.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { ROLE_KEYS } from '../dist/shared/constants.js'
import { revisionOf } from '../dist/shared/util.js'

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

test('observability: redaction, ring caps, metrics persistence + debounce + history rollover', async () => {
  const t = await tmp()
  const s = makeStack(t, { logLevel: 'debug' })
  try {
    await s.obs.init()
    s.obs.info('hello token=sk-1234567890abcdef', { apiKey: 'secret-value', nested: { token: 'abc123' }, ok: 1 })
    for (let i = 0; i < 230; i++) s.obs.debug(`m${i}`)
    const logs = s.obs.recentLogs(500)
    assert.equal(logs.length <= 200, true)
    assert.ok(!JSON.stringify(logs).includes('sk-1234567890abcdef'))
    assert.ok(!JSON.stringify(logs).includes('secret-value'))
    assert.equal(logs[logs.length - 1].msg.startsWith('m'), true)
    s.obs.recordError('PSTACK_INTERNAL', 'c1234567', 'boom password=hunter2', 'ctx Bearer xyz.abc')
    assert.equal(s.obs.recentErrors().length, 1)
    assert.ok(!JSON.stringify(s.obs.recentErrors()).includes('hunter2'))
    s.obs.increment('test.counter', 2)
    s.obs.increment('test.counter', 3)
    assert.equal(s.obs.countersSnapshot()['test.counter'], 5)
    s.clock.advance(1000)
    await s.obs.flush()
    const disk = JSON.parse(await readFile(s.paths.metricsFile, 'utf8'))
    assert.equal(disk.current.counters['test.counter'], 5)
    assert.equal(disk.totals['test.counter'], 5)
    // 跨日翻转进入 history
    s.clock.advance(24 * 60 * 60 * 1000)
    const snap = s.obs.snapshot()
    assert.equal(snap.current.counters['test.counter'], undefined)
    assert.equal(snap.history.length >= 1, true)
    assert.equal(snap.history.at(-1).counters['test.counter'], 5)
    s.obs.audit({ action: 'test.audit', actor: 'system', ok: true })
    await s.obs.flush()
    const auditText = await readFile(s.paths.auditFile, 'utf8')
    assert.ok(auditText.includes('test.audit'))
    await s.obs.dispose()
    // dispose 后写入闸门关闭：新的日志/审计不得再落盘
    const logBefore = await readFile(s.paths.logFile, 'utf8')
    s.obs.info('after-dispose-should-not-write')
    s.obs.audit({ action: 'after.dispose', actor: 'system', ok: true })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(await readFile(s.paths.logFile, 'utf8'), logBefore)
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('paths: defaults under DSH home and revisionOf stability', () => {
  const p = createPaths('/home/u/.dsh')
  assert.equal(p.base.endsWith(join('home', 'u', '.dsh', 'pstack-plus')), true)
  assert.equal(p.logFile.includes('logs'), true)
  const rev = revisionOf({ schemaVersion: 2, budget: 'large', roles: {}, extensions: {} })
  assert.match(rev, /^[0-9a-f]{16,64}$/)
  assert.equal(rev, revisionOf({ schemaVersion: 2, budget: 'large', roles: {}, extensions: {} }))
  assert.equal(ROLE_KEYS.length, 9)
})
