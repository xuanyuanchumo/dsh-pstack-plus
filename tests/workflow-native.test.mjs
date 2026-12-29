import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { fakeCtx } from './helpers/host-fakes.mjs'

const { ToolRestrictionController, registerToolRestrictionHooks } = await import(
  new URL('../dist/host/workflow/tool-restriction.js', import.meta.url).href
)
const { registerWorkflowPreload, readSessionTimeline } = await import(
  new URL('../dist/host/workflow/reminder-hook.js', import.meta.url).href
)
const { WorkflowService } = await import(new URL('../dist/app/workflow-service.js', import.meta.url).href)
const { normalizeSettings, defaultSettings } = await import(new URL('../dist/app/settings.js', import.meta.url).href)
const { FakeClock } = await import(new URL('../dist/host/adapters/clock.js', import.meta.url).href)

function workflowStub(initial = 'off') {
  const listeners = new Set()
  let mode = initial
  return {
    loads: [],
    async load(sid) {
      this.loads.push(sid)
      return { mode }
    },
    onModeChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setMode(next) {
      mode = next
      for (const fn of Array.from(listeners)) fn('s1', next, 'ui')
    },
    listeners,
  }
}

function fakeAgent(sid, restrictImpl) {
  const calls = []
  const disposals = []
  const agent = { session: { id: sid } }
  if (restrictImpl !== null) {
    agent.ctx = {
      tools: {
        restrict(filter) {
          calls.push(filter)
          return restrictImpl
            ? restrictImpl(filter, disposals)
            : () => {
                disposals.push(filter)
              }
        },
      },
    }
  }
  return { agent, calls, disposals }
}

function makeSettings(overrides = {}) {
  return () => ({ ...defaultSettings(), workflow: { ...defaultSettings().workflow, ...overrides } })
}

test('tool-restriction: agent/created 按模式收拢、模式切换即时生效/解除、重复应用幂等', async () => {
  const wf = workflowStub('on')
  const warnings = []
  const logger = { warn: (m, f) => warnings.push([m, f]) }
  const controller = new ToolRestrictionController({ workflow: wf, logger, settings: makeSettings(), apiAvailable: () => true })
  const c = fakeCtx()
  const off = registerToolRestrictionHooks(c.ctx, controller, wf)
  const a = fakeAgent('s1')

  await c.emit('agent/created', { agent: a.agent })
  assert.deepEqual(wf.loads, ['s1'])
  assert.equal(a.calls.length, 1)
  assert.deepEqual(a.calls[0], { deny: ['subagent', 'subagent_fork'] })
  assert.equal(controller.snapshot().restricted, 1)

  controller.apply(a.agent)
  await c.emit('agent/created', { agent: a.agent })
  assert.equal(a.calls.length, 1, '重复 apply/created 幂等')

  wf.setMode('off')
  assert.deepEqual(a.disposals, [{ deny: ['subagent', 'subagent_fork'] }])
  assert.equal(controller.snapshot().restricted, 0)
  assert.equal(controller.snapshot().agents, 1)

  wf.setMode('on')
  assert.equal(a.calls.length, 2, '再次开启重新收拢')
  assert.equal(controller.snapshot().restricted, 1)

  await c.emit('agent/disposed', { agent: a.agent })
  assert.equal(a.disposals.length, 2, 'agent 销毁释放 disposer')
  assert.equal(controller.snapshot().agents, 0)
  off()
  assert.equal(wf.listeners.size, 0, '卸载移除模式订阅')
})

test('tool-restriction: 缺 restrict/抛错如实记录 unsupported/failed；配置关闭与卸载释放', async () => {
  const wf = workflowStub('on')
  const warnings = []
  const logger = { warn: (m, f) => warnings.push([m, f]) }
  let enabled = true
  const settings = () => ({ ...defaultSettings(), workflow: { ...defaultSettings().workflow, enabled, restrictNativeTools: enabled } })
  const controller = new ToolRestrictionController({ workflow: wf, logger, settings, apiAvailable: () => true })
  const c = fakeCtx()
  const off = registerToolRestrictionHooks(c.ctx, controller, wf)

  const unsupported = fakeAgent('s1', null)
  await c.emit('agent/created', { agent: unsupported.agent })
  const failing = fakeAgent('s1', () => {
    throw new Error('unscoped context')
  })
  await c.emit('agent/created', { agent: failing.agent })
  let snap = controller.snapshot()
  assert.equal(snap.unsupported, 1)
  assert.equal(snap.failed, 1)
  assert.equal(snap.restricted, 0)
  assert.ok(warnings.some(([m]) => m === 'workflow.tool_restrict_failed'))

  const ok = fakeAgent('s2')
  await c.emit('agent/created', { agent: ok.agent })
  assert.equal(controller.snapshot().restricted, 1)
  enabled = false
  off()
  assert.equal(ok.disposals.length, 1, '卸载释放已收拢 agent 的 disposer')
  assert.equal(controller.snapshot().agents, 0)
})

test('settings: restrictNativeTools 默认 true，可显式关闭并容忍非法值', () => {
  assert.equal(defaultSettings().workflow.restrictNativeTools, true)
  assert.equal(normalizeSettings({}).settings.workflow.restrictNativeTools, true)
  assert.equal(normalizeSettings({ workflow: { restrictNativeTools: false } }).settings.workflow.restrictNativeTools, false)
  const bad = normalizeSettings({ workflow: { restrictNativeTools: 'yes' } })
  assert.equal(bad.settings.workflow.restrictNativeTools, true)
  assert.ok(bad.warnings.some((w) => w.includes('restrictNativeTools')))
})

test('workflow preload + timeline: agent/created 预加载状态；turn/start 与压缩后 usage 语义', async () => {
  const wf = workflowStub('on')
  const c = fakeCtx()
  const off = registerWorkflowPreload(c.ctx, { workflow: wf, logger: { warn: () => {} } })
  await c.emit('agent/created', { agent: { session: { id: 's3' } } })
  assert.deepEqual(wf.loads, ['s3'])
  off()

  const session = {
    requestContext: () => ({ contextWindow: 100000 }),
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 20 } } },
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 300, cacheReadTokens: 400, outputTokens: 50 } } },
    ],
  }
  assert.deepEqual(readSessionTimeline(session), { turn: 3, usedTokens: 750, contextWindow: 100000 })
  const compacted = {
    requestContext: () => ({ contextWindow: 100000 }),
    snapshotEvents: () => [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'assistant/message', data: { usage: { inputTokens: 90000, outputTokens: 500 } } },
      { type: 'compaction/end', data: {} },
    ],
  }
  assert.deepEqual(readSessionTimeline(compacted), { turn: 1, contextWindow: 100000 }, '成功压缩后 usage 失效但不跳过 turn/start')
})

test('workflow service: contextForStep 同步推进当前步骤提醒、同轮幂等、跨轮清理、压缩可同轮重注入', async () => {
  const root = await (
    await import('node:fs/promises')
  ).mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(), 'psp-wf-sync-'))
  try {
    const { NodeFilePort } = await import('../dist/host/adapters/node-files.js')
    const { createPaths } = await import('../dist/app/paths.js')
    const { ObservabilityService } = await import('../dist/app/observability.js')
    const files = new NodeFilePort()
    const clock = new FakeClock()
    const paths = createPaths(root)
    const settings = makeSettings()
    const obs = new ObservabilityService({ files, clock, paths, settings, hostVersion: 'test' })
    const wf = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
    await wf.load('sess_sync')
    await wf.setMode('sess_sync', 'on')
    assert.equal(wf.contextForStep('sess_sync', { turn: 5 }).inject, false)
    const r6 = wf.contextForStep('sess_sync', { turn: 6, step: 0 })
    assert.equal(r6.inject, true)
    assert.equal(r6.trigger, 'first-turn-threshold')
    assert.ok(r6.text && r6.text.includes('工作流提醒'))
    const same = wf.contextForStep('sess_sync', { turn: 6, step: 1 })
    assert.equal(same.inject, false)
    assert.equal(same.text, r6.text, '同轮后续步骤复用文本')
    assert.equal(wf.contextForStep('sess_sync', { turn: 7 }).text, undefined, '跨轮立即清空旧提醒（装配当前步骤前）')

    // 同轮内触发压缩：允许重注入补偿旧 runtime-context 失效
    const r7 = wf.contextForStep('sess_sync', { turn: 7 })
    assert.equal(r7.inject, false)
    await wf.onCompact('sess_sync')
    const rc = wf.contextForStep('sess_sync', { turn: 7 })
    assert.equal(rc.inject, true)
    assert.equal(rc.trigger, 'compact')
    assert.ok(rc.text && rc.text.includes('触发：compact'))
    await new Promise((r) => setTimeout(r, 30))
    const persisted = JSON.parse(await files.readText(`${paths.sessionsDir}/sess_sync.json`))
    assert.equal(persisted.lastReminderTurn, 7)
    assert.equal(persisted.remindersUsed, 2)
    assert.equal(persisted.compactPending, undefined)
  } finally {
    await (await import('node:fs/promises')).rm(root, { recursive: true, force: true })
  }
})
