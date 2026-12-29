import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { HostSubagentAdapter } from '../dist/host/adapters/subagent.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const ctxOf = (services) => ({ get: (n) => services[n] })
test('subagent adapter: external provider skips name/agentPreset and still injects persona prefix; failure mapping', async () => {
  const calls = []
  let mode = 'ok'
  const provider = {
    name: 'spawn',
    continuable: false,
    capabilities: { agentOptions: false, agentPreset: true, outputSchema: false, depthLimit: false },
  }
  const svc = {
    getProvider: (n) => (n === 'spawn' ? provider : undefined),
    startActivation: async (spec) => {
      calls.push(spec)
      if (mode === 'throw') throw Object.assign(new Error('max depth exceeded token=sk-1234567890abcdef'), { code: 'DEPTH' })
      if (mode === 'nochild') return { name: '' }
      const r =
        mode === 'error'
          ? Promise.resolve({ stopReason: 'error', diagnostic: 'model failed', output: [{ type: 'text', text: 'partial' }] })
          : mode === 'aborted'
            ? Promise.resolve({ stopReason: 'aborted', output: [] })
            : mode === 'rejectAbort'
              ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
              : mode === 'reject'
                ? Promise.reject(new Error('infra down key=sk-abcdef1234567890'))
                : mode === 'huge'
                  ? Promise.resolve({ stopReason: 'completed', output: [], structured: { blob: 'x'.repeat(20000) } })
                  : Promise.resolve({ stopReason: 'completed', output: [], structured: { small: 1 } })
      return { childId: mode === 'error2' ? undefined : 'child-2', result: r }
    },
  }
  const adapter = new HostSubagentAdapter(ctxOf({ subagents: svc }), { readSkillPrompt: async () => 'SHOULD NOT USE' }, logger)
  const base = {
    parentAgent: { id: 'p' },
    parentSessionId: 's',
    prompt: 'do',
    agentPreset: 'comment-sicko',
    label: 'Arena Judge',
    agentOptions: { model: 'm' },
    maxDepth: 2,
  }
  const h = await adapter.start(base)
  assert.equal('name' in calls[0], false, '外部 provider + caller 不能传 name')
  assert.equal('agentPreset' in calls[0], false, 'pstack 预设是 persona 前缀，绝不向宿主传未知 agentPreset id')
  assert.equal('agentOptions' in calls[0], false)
  assert.equal('maxDepth' in calls[0], false)
  assert.ok(calls[0].prompt[0].text.includes('ruthless code reviewer') && calls[0].prompt[0].text.endsWith('do'), '统一经 persona 前缀注入')
  const res = await h.result
  assert.equal(res.ok, true)
  assert.deepEqual(res.structured, { small: 1 })
  assert.ok(res.output.includes('"small":1'))

  mode = 'huge'
  const hHuge = await adapter.start({ ...base, label: '1234' })
  const rHuge = await hHuge.result
  assert.equal(rHuge.ok, true)
  assert.equal(rHuge.structured, undefined)
  assert.ok(Buffer.byteLength(rHuge.output, 'utf8') <= 16 * 1024)
  assert.ok(rHuge.output.length > 0)

  mode = 'error'
  const rErr = await (await adapter.start(base)).result
  assert.equal(rErr.ok, false)
  assert.equal(rErr.code, 'PSTACK_DELEGATE_FAILED')
  assert.equal(rErr.stopReason, 'error')
  assert.ok(rErr.message.includes('model failed'))

  mode = 'aborted'
  const rAborted = await (await adapter.start(base)).result
  assert.equal(rAborted.ok, false)
  assert.equal(rAborted.cancelled, true)
  assert.equal(rAborted.code, 'PSTACK_DELEGATE_CANCELLED')

  mode = 'rejectAbort'
  const rRejA = await (await adapter.start(base)).result
  assert.equal(rRejA.cancelled, true)

  mode = 'reject'
  const rRej = await (await adapter.start(base)).result
  assert.equal(rRej.ok, false)
  assert.equal(rRej.code, 'PSTACK_DELEGATE_FAILED')
  assert.ok(!rRej.message.includes('sk-abcdef1234567890'))

  mode = 'throw'
  await assert.rejects(
    () => adapter.start(base),
    (e) => e.code === 'DEPTH' && !e.message.includes('sk-1234567890abcdef'),
  )
  mode = 'nochild'
  await assert.rejects(
    () => adapter.start(base),
    (e) => e.code === 'SPAWN_FAILED',
  )

  const noProv = new HostSubagentAdapter(
    ctxOf({ subagents: { getProvider: () => undefined, startActivation: async () => ({}) } }),
    { readSkillPrompt: async () => null },
    logger,
  )
  assert.equal(noProv.available(), false)
  await assert.rejects(
    () => noProv.start(base),
    (e) => e.code === 'UNAVAILABLE',
  )
  await assert.rejects(
    () => adapter.start({ ...base, parentAgent: null }),
    (e) => e.code === 'UNAUTHORIZED',
  )
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    () => adapter.start({ ...base, signal: aborted.signal }),
    (e) => e.code === 'CANCELLED',
  )
})

test('subagent adapter: prefers spawn (fresh context) over fork and never passes host agentPreset', async () => {
  const startCalls = []
  const spawnP = {
    name: 'spawn',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
  }
  const forkP = {
    name: 'fork',
    continuable: true,
    inheritsParentContext: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
  }
  const svc = {
    getProvider: (n) => (n === 'spawn' ? spawnP : n === 'fork' ? forkP : undefined),
    startActivation: async (spec) => {
      startCalls.push(spec)
      return {
        childId: 'child-s',
        name: 'kid',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
      }
    },
  }
  const adapter = new HostSubagentAdapter(ctxOf({ subagents: svc }), { readSkillPrompt: async () => 'POTETO SKILL' }, logger)
  const h = await adapter.start({
    parentAgent: { id: 'p' },
    parentSessionId: 's',
    prompt: 'task',
    agentPreset: 'poteto-agent',
    label: 'Worker 1',
  })
  assert.equal(startCalls[0].provider, 'spawn')
  assert.equal('agentPreset' in startCalls[0], false)
  assert.equal(startCalls[0].name, 'worker-1')
  assert.ok(startCalls[0].prompt[0].text.includes('POTETO SKILL') && startCalls[0].prompt[0].text.endsWith('task'))
  assert.equal((await h.result).ok, true)
})

test('exec-utils: parent route prefers live Agent.model.current() over static options', async () => {
  const { parentRouteOf, agentOptionsOf } = await import('../dist/host/exec-utils.js')
  const agent = {
    options: { provider: 'p-static', model: 'm-static', reasoningEffort: 'low' },
    model: { current: () => ({ provider: 'p-live', model: 'm-live', reasoningEffort: 'high' }) },
  }
  assert.deepEqual(parentRouteOf(agent), { provider: 'p-live', model: 'm-live', effort: 'high' })
  assert.deepEqual(agentOptionsOf(agent), { provider: 'p-live', model: 'm-live', reasoningEffort: 'high' })
  const broken = {
    options: { provider: 'p-static', model: 'm-static' },
    model: {
      current: () => {
        throw new Error('switching')
      },
    },
  }
  assert.deepEqual(parentRouteOf(broken), { provider: 'p-static', model: 'm-static' })
  assert.deepEqual(agentOptionsOf(broken), { provider: 'p-static', model: 'm-static' })
  assert.equal(parentRouteOf({}), undefined)
  assert.equal(agentOptionsOf(null), undefined)
})
