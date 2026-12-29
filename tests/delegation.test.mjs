import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { DelegationService } from '../dist/app/delegation-service.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { fail } from '../dist/shared/errors.js'

const routePick = (over = {}) => {
  const picked = { kind: 'route', provider: 'anthropic', model: 'claude-a', effort: 'high', baseEffort: 'xhigh', vendor: 'anthropic' }
  return {
    ok: true,
    value: {
      role: 'bug-fix',
      def: { key: 'bug-fix', id: 'bug-fix', panel: false },
      picked,
      pickedIndex: 0,
      effectiveSummary: 'anthropic/claude-a @high',
      configuredText: 'anthropic/claude-a @xhigh',
      resolution: {
        role: 'bug-fix',
        configured: true,
        requested: null,
        effective: [picked],
        via: 'file',
        degraded: false,
        problems: [],
        budget: 'large',
      },
      ...over,
    },
  }
}

function makeCtx(opts = {}) {
  const clock = opts.clock ?? new FakeClock()
  const counters = {}
  const errors = []
  const obs = {
    increment: (k, n = 1) => {
      counters[k] = (counters[k] ?? 0) + n
    },
    recordError: (code, corr, msg, ctx) => {
      errors.push({ code, corr, msg, ctx })
    },
    audit() {},
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const settings = () => normalizeSettings(opts.settings ?? {}).settings
  const workflow = { recordError() {} }
  const roles = { resolve: opts.resolve ?? (async () => routePick()) }
  const calls = { start: [], interrupt: [] }
  let nextHandle =
    opts.nextHandle ??
    (async () => ({
      childId: 'child-1',
      runId: 'run-1',
      result: Promise.resolve({ ok: true, output: 'done!', summary: 'summary text', stopReason: 'completed' }),
    }))
  const subagents = {
    available: () => opts.available !== false,
    capacityOf: () => opts.capacity,
    start: async (req) => {
      calls.start.push(req)
      return nextHandle(req)
    },
    interrupt: async (id, parent) => {
      calls.interrupt.push({ id, parent })
      return opts.interruptResult !== false
    },
  }
  const svc = new DelegationService({ subagents, roles, workflow, observability: obs, clock, logger, settings })
  return {
    svc,
    clock,
    counters,
    errors,
    settings,
    roles,
    subagents,
    calls,
    setHandle: (fn) => {
      nextHandle = fn
    },
  }
}

test('delegate: foreground success maps route, preset, prompt header and ledger', async () => {
  const c = makeCtx()
  const res = await c.svc.delegate({
    parentAgent: { id: 'parent' },
    parentSessionId: 'sess_1',
    role: 'bug-fix',
    prompt: 'fix the bug',
    preset: 'poteto-agent',
    timeoutMs: 60000,
  })
  assert.equal(res.ok, true)
  assert.equal(res.value.status, 'completed')
  assert.equal(res.value.route, 'anthropic/claude-a @high')
  assert.equal(res.value.summary, 'summary text')
  assert.equal(res.value.output, 'done!')
  assert.equal(res.value.effort, 'high')
  assert.equal(res.value.preset, 'poteto-agent')
  const call = c.calls.start[0]
  assert.equal(call.agentPreset, 'poteto-agent')
  assert.deepEqual(call.agentOptions, { provider: 'anthropic', model: 'claude-a', reasoningEffort: 'high' })
  assert.equal(call.prompt.startsWith('[pstack-plus role: bug-fix]'), true)
  assert.equal(call.prompt.includes('fix the bug'), true)
  assert.equal(call.label, res.value.name)
  assert.equal(call.maxDepth, 2)
  assert.equal(c.counters['delegate.started'], 1)
  assert.equal(c.counters['delegate.completed'], 1)
  const list = c.svc.list('sess_1')
  assert.equal(list.active.length, 0)
  assert.equal(list.recent.length, 1)
  assert.equal(list.recent[0].state, 'done')
  assert.equal(c.clock.pending(), 1, '仅剩 prune 定时器')
  await c.svc.dispose()
  assert.equal(c.clock.pending(), 0)
})

test('delegate: validation errors and disabled/unavailable', async () => {
  const c = makeCtx({ available: false })
  assert.equal(
    (await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })).code,
    'PSTACK_HOST_CAPABILITY_MISSING',
  )
  const c2 = makeCtx({ settings: { delegate: { enabled: false } } })
  assert.equal(
    (await c2.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })).code,
    'PSTACK_HOST_CAPABILITY_MISSING',
  )
  const c3 = makeCtx()
  assert.equal((await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: '' })).code, 'PSTACK_ARG_INVALID')
  assert.equal(
    (await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x'.repeat(16001) })).code,
    'PSTACK_ARG_INVALID',
  )
  assert.equal((await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'unknown', prompt: 'x' })).code, 'PSTACK_ROLE_UNKNOWN')
  assert.equal(
    (await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', preset: 'evil' })).code,
    'PSTACK_DELEGATE_PRESET_UNAVAILABLE',
  )
  const aborted = new AbortController()
  aborted.abort()
  assert.equal(
    (await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', signal: aborted.signal })).code,
    'PSTACK_DELEGATE_CANCELLED',
  )
  assert.equal(c3.calls.start.length, 0)
  await c.svc.dispose()
  await c2.svc.dispose()
  await c3.svc.dispose()
})

test('delegate: capacity uses stricter of host and ledger; background respects active limit', async () => {
  let release
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const c = makeCtx({
    settings: { delegate: { maxActivePerParent: 1 } },
    nextHandle: async () => ({ childId: 'child', runId: 'run', result: pending }),
  })
  const r1 = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'one', background: true })
  assert.equal(r1.ok, true)
  assert.equal(r1.value.status, 'running')
  const r2 = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'two' })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'PSTACK_DELEGATE_CAPACITY')
  assert.equal(r2.details.limit, 1)
  // 另一个父会话不受影响
  const other = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's_other', role: 'bug-fix', prompt: 'three', background: true })
  assert.equal(other.ok, true)
  release({ ok: true, summary: 'finished' })
  await new Promise((r) => setImmediate(r))
  const list = c.svc.list('s')
  assert.equal(list.active.length, 0)
  assert.equal(list.recent[0].state, 'done')
  assert.equal(list.recent[0].summary, 'finished')
  await c.svc.dispose()

  const c2 = makeCtx({ capacity: { limit: 0, active: 0 } })
  const incap = await c2.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(incap.code, 'PSTACK_DELEGATE_CAPACITY')
  await c2.svc.dispose()

  const c3 = makeCtx({ capacity: { limit: 10, active: 10 } })
  const hostFull = await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(hostFull.code, 'PSTACK_DELEGATE_CAPACITY')
  await c3.svc.dispose()
})

test('delegate: timeout interrupts child, marks failed, records error, clears timers', async () => {
  const c = makeCtx({
    nextHandle: async () => ({ childId: 'child-t', runId: 'run-t', result: new Promise(() => {}) }),
  })
  const r = await c.svc.delegate({
    parentAgent: { id: 'p' },
    parentSessionId: 'sess_t',
    role: 'bug-fix',
    prompt: 'slow',
    background: true,
    timeoutMs: 5000,
  })
  assert.equal(r.ok, true)
  c.clock.advance(5000)
  await new Promise((res) => setImmediate(res))
  assert.equal(c.calls.interrupt.length, 1)
  assert.equal(c.calls.interrupt[0].id, 'child-t')
  const rec = c.svc.list('sess_t').recent[0]
  assert.equal(rec.state, 'failed')
  assert.equal(rec.errorCode, 'PSTACK_DELEGATE_TIMEOUT')
  assert.equal(rec.stopReason, 'timeout')
  assert.equal(c.counters['delegate.timeouts'], 1)
  assert.ok(c.errors.some((e) => e.code === 'PSTACK_DELEGATE_TIMEOUT'))
  await c.svc.dispose()
})

test('delegate: foreground timeout returns Result failure and error details', async () => {
  const c = makeCtx({ nextHandle: async () => ({ childId: 'child-f', runId: 'run-f', result: new Promise(() => {}) }) })
  const p = c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'slow', timeoutMs: 5000 })
  await new Promise((res) => setImmediate(res))
  c.clock.advance(5000)
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PSTACK_DELEGATE_TIMEOUT')
  assert.equal(r.details.timeoutMs, 5000)
  await c.svc.dispose()
})

test('delegate: abort signal cancels running child and closes abort-during-start race', async () => {
  // abort 发生在 start 尚未返回 childId 期间 → start 返回后必须补发 interrupt
  const c = makeCtx()
  let releaseStart, releaseResult
  c.setHandle(async () => {
    await new Promise((r) => {
      releaseStart = r
    })
    return {
      childId: 'child-a',
      runId: 'run-a',
      result: new Promise((r) => {
        releaseResult = r
      }),
    }
  })
  const ctrl = new AbortController()
  const p = c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', signal: ctrl.signal, timeoutMs: 60000 })
  await new Promise((r) => setImmediate(r))
  ctrl.abort()
  releaseStart()
  await new Promise((r) => setImmediate(r))
  assert.equal(c.calls.interrupt.length, 1)
  assert.equal(c.calls.interrupt[0].id, 'child-a')
  releaseResult({ ok: false, cancelled: true, code: 'PSTACK_DELEGATE_CANCELLED', message: 'aborted', stopReason: 'aborted' })
  const r = await p
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PSTACK_DELEGATE_CANCELLED')
  assert.equal(c.svc.list('s').recent[0].state, 'cancelled')
  await c.svc.dispose()

  // 运行中 abort
  const c2 = makeCtx({ nextHandle: async () => ({ childId: 'child-b', runId: 'run-b', result: new Promise(() => {}) }) })
  const ctrl2 = new AbortController()
  const p2 = c2.svc.delegate({
    parentAgent: {},
    parentSessionId: 's2',
    role: 'bug-fix',
    prompt: 'x',
    signal: ctrl2.signal,
    background: true,
    timeoutMs: 60000,
  })
  const r2 = await p2
  assert.equal(r2.ok, true)
  ctrl2.abort()
  await new Promise((r) => setImmediate(r))
  assert.equal(c2.calls.interrupt.length, 1)
  assert.equal(c2.svc.list('s2').active[0].state, 'cancelling')
  await c2.svc.dispose()
})

test('delegate: start failure maps error codes and records failed state', async () => {
  for (const [msg, code] of [
    ['ACTIVATION_LIMIT_REACHED capacity', 'PSTACK_DELEGATE_CAPACITY'],
    ['max depth exceeded', 'PSTACK_DELEGATE_DEPTH'],
    ['invalid preset', 'PSTACK_DELEGATE_PRESET_UNAVAILABLE'],
    ['boom', 'PSTACK_DELEGATE_SPAWN_FAILED'],
  ]) {
    const c = makeCtx({
      nextHandle: async () => {
        throw new Error(msg)
      },
    })
    const r = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
    assert.equal(r.ok, false)
    assert.equal(r.code, code)
    const rec = c.svc.list('s').recent[0]
    assert.equal(rec.state, 'failed')
    assert.equal(rec.errorCode, 'PSTACK_DELEGATE_SPAWN_FAILED')
    await c.svc.dispose()
  }
})

test('delegate: rejected handle.result maps to PSTACK_DELEGATE_FAILED; host fail code propagated', async () => {
  const c = makeCtx({ nextHandle: async () => ({ childId: 'c1', result: Promise.reject(new Error('connection dropped')) }) })
  const r = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'PSTACK_DELEGATE_FAILED')
  assert.ok(r.message.includes('connection dropped'))
  await c.svc.dispose()

  const c2 = makeCtx({
    nextHandle: async () => ({
      childId: 'c2',
      result: Promise.resolve({ ok: false, code: 'PSTACK_DELEGATE_FAILED', message: 'host failed', stopReason: 'error' }),
    }),
  })
  const r2 = await c2.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(r2.code, 'PSTACK_DELEGATE_FAILED')
  assert.equal(c2.svc.list('s').recent[0].state, 'failed')
  await c2.svc.dispose()

  // 未知错误码回退 SPAWN_FAILED
  const c3 = makeCtx({ nextHandle: async () => ({ childId: 'c3', result: Promise.resolve({ ok: false, code: 'WAT', message: 'weird' }) }) })
  const r3 = await c3.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(r3.code, 'PSTACK_DELEGATE_SPAWN_FAILED')
  await c3.svc.dispose()
})

test('delegate: interrupt targets only own session descendants; updates state; errors handled', async () => {
  const c = makeCtx({ nextHandle: async () => ({ childId: 'kid-1', runId: 'run-x', result: new Promise(() => {}) }) })
  const started = await c.svc.delegate({
    parentAgent: { id: 'pa' },
    parentSessionId: 'sess_i',
    role: 'bug-fix',
    prompt: 'x',
    background: true,
    timeoutMs: 60000,
  })
  assert.equal(started.ok, true)
  assert.equal((await c.svc.interrupt('sess_other', {}, 'kid-1')).code, 'PSTACK_DELEGATE_NOT_FOUND')
  assert.equal((await c.svc.interrupt('sess_i', {}, '')).code, 'PSTACK_ARG_INVALID')
  const byName = await c.svc.interrupt('sess_i', { id: 'pa' }, started.value.name)
  assert.equal(byName.ok, true)
  assert.equal(byName.value.state, 'cancelling')
  assert.deepEqual(c.calls.interrupt.at(-1), { id: 'kid-1', parent: { id: 'pa' } })
  assert.equal(c.svc.list('sess_i').active[0].state, 'cancelling')
  await c.svc.dispose()

  const c2 = makeCtx({ interruptResult: false, nextHandle: async () => ({ childId: 'kid-2', result: new Promise(() => {}) }) })
  await c2.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', background: true })
  const denied = await c2.svc.interrupt('s', {}, 'kid-2')
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'PSTACK_DELEGATE_INTERRUPT_DENIED')
  await c2.svc.dispose()
})

test('delegate: resolve failure propagates without creating record; noteHostEnd updates stopReason', async () => {
  const c = makeCtx({ resolve: async () => fail('PSTACK_ROUTE_NOT_FOUND', undefined, 'no route') })
  const r = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x' })
  assert.equal(r.code, 'PSTACK_ROUTE_NOT_FOUND')
  assert.equal(c.calls.start.length, 0)
  assert.equal(c.svc.list('s').active.length + c.svc.list('s').recent.length, 0)
  await c.svc.dispose()

  const c2 = makeCtx({ nextHandle: async () => ({ childId: 'k', runId: 'run-note', result: new Promise(() => {}) }) })
  await c2.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', background: true })
  c2.svc.noteHostEnd('run-note', 'aborted')
  assert.equal(c2.svc.list('s').active[0].stopReason, 'aborted')
  await c2.svc.dispose()
})

test('delegate: preset defaults from settings and panel role propagates panelIndex', async () => {
  const panelPick = routePick()
  panelPick.value.def = { key: 'arena runners', id: 'arena-runners', panel: true }
  panelPick.value.role = 'arena runners'
  const c = makeCtx({ settings: { delegate: { defaultAgentPreset: 'comment-sicko' } }, resolve: async () => panelPick })
  const r = await c.svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'arena runners', prompt: 'judge this', panelIndex: 0 })
  assert.equal(r.ok, true)
  assert.equal(c.calls.start[0].agentPreset, 'comment-sicko')
  assert.equal(r.value.panelIndex, 0)
  assert.equal(c.calls.start[0].prompt.startsWith('[pstack-plus role: arena runners #1]'), true)
  await c.svc.dispose()
})
