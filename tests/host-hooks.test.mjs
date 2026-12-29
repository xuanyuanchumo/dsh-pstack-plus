import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { fakeCtx } from './helpers/host-fakes.mjs'

const { registerReminderEvents, registerPromptContext, readContextUsage } = await import(
  new URL('../dist/host/workflow/reminder-hook.js', import.meta.url).href
)
function makeWorkflowStub() {
  const calls = []
  return {
    calls,
    applyStep: async (sid, input) => {
      calls.push(['applyStep', sid, input])
      return { inject: false, reason: 'stub' }
    },
    renderContext: (sid) => `REMINDER:${sid}`,
    onCompact: async (sid) => {
      calls.push(['onCompact', sid])
    },
  }
}

test('reminder-hook: agent/pre-step 仅在 next 成功后 applyStep；reject 跳过；disabled 跳过；异常不抛出', async () => {
  const wf = makeWorkflowStub()
  const warns = []
  const logger = { warn: (msg, fields) => warns.push([msg, fields]) }
  const c = fakeCtx()
  let enabled = true
  const off = registerReminderEvents(c.ctx, { workflow: wf, logger, settingsEnabled: () => enabled })

  const ev = (sid, turn, step, extraSession = {}) => ({
    agent: { id: sid, session: { id: sid, ...extraSession } },
    turn,
    step,
    signal: new AbortController().signal,
    modelSelection: { provider: 'p', model: 'm' },
  })
  // next apply → applyStep
  const decision = { kind: 'apply' }
  const out = await c.emit('agent/pre-step', ev('s1', 3, 2), async () => decision)
  assert.equal(out, decision)
  assert.deepEqual(wf.calls[0], ['applyStep', 's1', { turn: 3, step: 2 }])

  // next reject → 不 applyStep
  wf.calls.length = 0
  const rejected = { kind: 'reject', reason: 'blocked' }
  assert.equal(await c.emit('agent/pre-step', ev('s1', 4, 1), async () => rejected), rejected)
  assert.equal(wf.calls.length, 0)

  // disabled → 不 applyStep
  enabled = false
  await c.emit('agent/pre-step', ev('s1', 5, 1), async () => decision)
  assert.equal(wf.calls.length, 0)
  enabled = true

  // applyStep 抛错 → 不向宿主冒泡，记录告警
  const orig = wf.applyStep
  wf.applyStep = async () => {
    throw new Error('disk full')
  }
  assert.equal(await c.emit('agent/pre-step', ev('s1', 6, 1), async () => decision), decision)
  assert.ok(warns.some(([m]) => m === 'workflow.pre_step_failed'))
  wf.applyStep = orig

  // next reject（异常抛出）→ 冒泡拒绝，由宿主处理
  await assert.rejects(
    () =>
      c.emit('agent/pre-step', ev('s1', 7, 1), async () => {
        throw new Error('host veto')
      }),
    /host veto/,
  )
  off()
  assert.equal((c.listeners.get('agent/pre-step') ?? []).length, 0, '清理后移除监听')
})

test('reminder-hook: 上下文占用从 Session requestContext + 最近 assistant usage 推导，成功压缩后失效', () => {
  const agent = {
    session: {
      requestContext: () => ({ provider: 'p', model: 'm', contextWindow: 100000 }),
      snapshotEvents: () => [
        { type: 'assistant/message', data: { usage: { inputTokens: 1000, outputTokens: 100 } } },
        { type: 'compaction/end', data: { error: 'boom' } }, // 失败压缩不重置
        {
          type: 'assistant/message',
          data: { usage: { inputTokens: 10000, cacheReadTokens: 20000, cacheWriteTokens: 500, outputTokens: 1500 } },
        },
      ],
    },
  }
  assert.deepEqual(readContextUsage(agent), { usedTokens: 32000, contextWindow: 100000 })

  const total = {
    session: {
      requestContext: () => ({ contextWindow: 64000 }),
      snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { totalTokens: 12000, inputTokens: 1, outputTokens: 1 } } }],
    },
  }
  assert.deepEqual(readContextUsage(total), { usedTokens: 12000, contextWindow: 64000 })

  const compacted = {
    session: {
      requestContext: () => ({ contextWindow: 64000 }),
      snapshotEvents: () => [
        { type: 'assistant/message', data: { usage: { inputTokens: 50000, outputTokens: 1000 } } },
        { type: 'compaction/end', data: {} },
      ],
    },
  }
  assert.deepEqual(readContextUsage(compacted), { contextWindow: 64000 }, '成功压缩后旧 usage 失效')

  assert.deepEqual(readContextUsage({}), {})
  assert.deepEqual(readContextUsage(null), {})
  const broken = {
    session: {
      requestContext: () => {
        throw new Error('x')
      },
      snapshotEvents: () => [],
    },
  }
  assert.deepEqual(readContextUsage(broken), {})
  const partial = {
    session: {
      requestContext: () => ({ contextWindow: -1 }),
      snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { inputTokens: 10 } } }],
    },
  }
  assert.deepEqual(readContextUsage(partial), {}, '缺 outputTokens 不臆造占用')
})

test('reminder-hook: pre-step 把上下文占用传给 applyStep；session/event 压缩结束触发 onCompact', async () => {
  const wf = makeWorkflowStub()
  const logger = { warn: () => {} }
  const c = fakeCtx()
  const off = registerReminderEvents(c.ctx, { workflow: wf, logger, settingsEnabled: () => true })
  const agent = {
    id: 's2',
    session: {
      id: 's2',
      requestContext: () => ({ contextWindow: 100000 }),
      snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { inputTokens: 35000, outputTokens: 5000 } } }],
    },
  }
  await c.emit('agent/pre-step', { agent, turn: 1, step: 1 }, async () => ({ kind: 'apply' }))
  assert.deepEqual(wf.calls[0], ['applyStep', 's2', { turn: 1, step: 1, usedTokens: 40000, contextWindow: 100000 }])

  wf.calls.length = 0
  c.emitSync = true
  await c.emit('session/event', { id: 's2' }, { type: 'compaction/end', data: { error: 'failed' } })
  // onCompact 是异步 void 调用；error 情况不触发
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(wf.calls.length, 0)
  await c.emit('session/event', { id: 's2' }, { type: 'compaction/end', data: {} })
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(wf.calls[0], ['onCompact', 's2'])
  await c.emit('session/event', { id: 's2' }, { type: 'turn/start', data: {} })
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(wf.calls.length, 1)
  // onCompact 拒绝时记录日志不产生未处理拒绝
  wf.onCompact = async () => {
    throw new Error('io')
  }
  const warns = []
  const c2 = fakeCtx()
  const off2 = registerReminderEvents(c2.ctx, { workflow: wf, logger: { warn: (m) => warns.push(m) }, settingsEnabled: () => true })
  await c2.emit('session/event', { id: 's3' }, { type: 'compaction/end', data: {} })
  await new Promise((r) => setTimeout(r, 5))
  assert.ok(warns.includes('workflow.compact_hook_failed'))
  off()
  off2()
})

test('reminder-hook: systemPrompt.context 同步文本函数、required/interpolate 配置与异常兜底', () => {
  let captured = null
  const sp = {
    context: (def) => {
      captured = def
      return () => {
        captured = null
      }
    },
  }
  const c = fakeCtx({ systemPrompt: sp })
  let renderImpl = (sid) => `REMINDER:${sid}`
  const wf = { renderContext: (sid) => renderImpl(sid) }
  const off = registerPromptContext(c.ctx, { workflow: wf, logger: { warn: () => {} } })
  assert.ok(captured)
  assert.equal(captured.name, 'pstack-plus:workflow')
  assert.equal(captured.order, 850)
  assert.equal(captured.required, true)
  assert.equal(captured.interpolate, false)
  assert.equal(typeof captured.text, 'function')
  assert.equal(captured.text({ session: { id: 's9' } }), 'REMINDER:s9')
  assert.equal(captured.text({}), '')
  assert.equal(captured.text(null), '')
  renderImpl = () => {
    throw new Error('boom')
  }
  assert.equal(captured.text({ session: { id: 's9' } }), '', '渲染异常返回空串不破坏宿主 prompt 组装')
  off()
  assert.equal(captured, null)
  // 服务缺失 → 无操作清理器
  const off2 = registerPromptContext(fakeCtx({}).ctx, { workflow: wf, logger: { warn: () => {} } })
  off2()
})
