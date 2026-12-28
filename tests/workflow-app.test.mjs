import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock, SystemClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings, defaultSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { RoleService } from '../dist/app/role-service.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { CONFIG_SCHEMA_VERSION, ROLE_KEYS } from '../dist/shared/constants.js'
import { revisionOf } from '../dist/shared/util.js'

async function tmp(prefix = 'psp-') { return mkdtemp(join(tmpdir(), prefix)) }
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
    models: async () => [{ id: 'claude-a', vendor: 'anthropic' }, { id: 'claude-plain', vendor: 'anthropic' }],
    detail: async (_p, m) => (m === 'claude-a'
      ? { efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', vendor: 'anthropic', contextWindow: 1000 }
      : { efforts: [], vendor: 'anthropic' }),
  }
  const catalog = new ModelCatalogService(port, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  return { root, clock, files, paths, settings, obs, port, catalog, roles, workflow }
}

test('workflow service: mode, checkpoint at turn, compact consumed once, persistence, corrupt quarantine', async () => {
  const t = await tmp(); const s = makeStack(t)
  try {
    await s.obs.init()
    assert.equal(await s.workflow.getMode('sess_wf'), 'off')
    const on = await s.workflow.setMode('sess_wf', 'on')
    assert.equal(on.ok, true)
    assert.equal(on.value.mode, 'on')
    const sOn = await s.workflow.status('sess_wf')
    assert.equal(sOn.state.mode, 'on')

    const p5 = await s.workflow.prepareReminder('sess_wf', { turn: 5, step: 0 })
    assert.equal(p5.inject, false)
    // 两阶段协议（独立会话）：pending 期间不得重复注入
    const p6 = await s.workflow.prepareReminder('sess_wf', { turn: 6, step: 0 })
    assert.equal(p6.inject, true)
    assert.equal(p6.trigger, 'first-turn-threshold')
    const again = await s.workflow.prepareReminder('sess_wf', { turn: 6, step: 1 })
    assert.equal(again.inject, false, 'pending 期间不得重复注入')
    assert.equal(again.reason, 'reminder already in flight for this session')
    const c1 = await s.workflow.commitReminder('sess_wf')
    assert.equal(c1.ok, true)
    assert.equal(c1.value.remindersUsed, 1)

    // applyStep 端到端（新会话 sess_wf2）：同一 turn 后续 step 沿用本轮 runtime-context，新 turn 清空
    await s.workflow.setMode('sess_wf2', 'on')
    const a6 = await s.workflow.applyStep('sess_wf2', { turn: 6, step: 0 })
    assert.equal(a6.inject, true)
    assert.equal(s.workflow.renderContext('sess_wf2').length > 0, true)
    const a6b = await s.workflow.applyStep('sess_wf2', { turn: 6, step: 1 })
    assert.equal(a6b.inject, false)
    assert.equal(s.workflow.renderContext('sess_wf2').length > 0, true, '同一 turn 内后续 step 沿用本轮 runtime-context 文本')
    await s.workflow.applyStep('sess_wf2', { turn: 7, step: 0 })
    assert.equal(s.workflow.renderContext('sess_wf2'), '')

    // compact：一次注入后 compactPending 必须被清除；本轮仍保留 runtime-context 文本
    await s.workflow.onCompact('sess_wf')
    const st = await s.workflow.status('sess_wf')
    assert.equal(st.state.compactPending, true)
    const pc = await s.workflow.applyStep('sess_wf', { turn: 8, step: 0 })
    assert.equal(pc.inject, true)
    assert.equal(pc.trigger, 'compact')
    assert.equal(s.workflow.renderContext('sess_wf').length > 0, true)
    assert.equal((await s.workflow.status('sess_wf')).state.compactPending, false)
    const afterCompact = await s.workflow.applyStep('sess_wf', { turn: 9, step: 0 })
    assert.equal(afterCompact.inject, false)
    assert.notEqual(afterCompact.trigger, 'compact')
    assert.equal(s.workflow.renderContext('sess_wf'), '')

    // interval turn: lastReminderTurn=8 (commit of compact consumed pending at turn 8), turn 12 → interval
    const p12 = await s.workflow.applyStep('sess_wf', { turn: 12, step: 0 })
    assert.equal(p12.inject, true)
    assert.equal(p12.trigger, 'interval-turn')
    assert.equal(s.workflow.renderContext('sess_wf').includes('interval-turn'), true)

    // 持久化：重建 service 从文件读回
    s.workflow.resetMemoryForTest()
    const st2 = await s.workflow.status('sess_wf')
    assert.equal(st2.state.mode, 'on')
    assert.equal(st2.state.remindersUsed, 3)

    // 损坏状态隔离回退
    const sf = join(s.paths.sessionsDir, 'sess_bad.json')
    await writeFile(sf, '{bad', 'utf8')
    const bad = await s.workflow.status('sess_bad')
    assert.equal(bad.state.mode, 'off')
    assert.ok((await readdir(s.paths.quarantineDir)).some((n) => n.startsWith('session-sess_bad')))

    // resetForCompact
    const rc = await s.workflow.resetForCompact('sess_wf')
    assert.equal(rc.ok, true)
    assert.equal(rc.value.remindersUsed, 0)
    assert.equal(rc.value.compactPending, true)
    // off 清空 active 提醒
    await s.workflow.setMode('sess_wf', 'off')
    assert.equal(s.workflow.renderContext('sess_wf'), '')
    assert.equal((await s.workflow.prepareReminder('sess_wf', { turn: 30, step: 0 })).inject, false)
    const off = await s.workflow.setMode('sess_wf', 'off')
    assert.equal(off.ok, true)
  } finally { await rm(t, { recursive: true, force: true }) }
})

