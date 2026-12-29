import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { HostSubagentAdapter } from '../dist/host/adapters/subagent.js'
import { buildPresetStatus, collectHostPresets, decideDelegationPreset, PERSONA_PRESETS } from '../dist/host/adapters/preset-policy.js'
import { DelegationService } from '../dist/app/delegation-service.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings } from '../dist/app/settings.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const provider = (over = {}) => ({ name: 'spawn', supportsAgentPreset: true, inheritsParentContext: false, ...over })
const allPresets = new Set(PERSONA_PRESETS)

test('preset policy: 仅能力+非继承+宿主健康同名预设同时满足才走 native', () => {
  assert.deepEqual(decideDelegationPreset('general', provider(), allPresets), { mode: 'none', reason: 'general' })
  assert.deepEqual(decideDelegationPreset('poteto-agent', provider(), allPresets), { mode: 'native', reason: 'native' })
  assert.deepEqual(decideDelegationPreset('poteto-agent', provider({ name: null }), allPresets), {
    mode: 'prompt-fallback',
    reason: 'provider-unavailable',
  })
  assert.deepEqual(decideDelegationPreset('poteto-agent', provider({ supportsAgentPreset: false }), allPresets), {
    mode: 'prompt-fallback',
    reason: 'provider-lacks-agentPreset',
  })
  assert.deepEqual(decideDelegationPreset('poteto-agent', provider({ inheritsParentContext: true }), allPresets), {
    mode: 'prompt-fallback',
    reason: 'provider-inherits-parent-context',
  })
  assert.deepEqual(decideDelegationPreset('poteto-agent', provider(), new Set()), {
    mode: 'prompt-fallback',
    reason: 'host-preset-registry-empty',
  })
  assert.deepEqual(decideDelegationPreset('comment-sicko', provider(), new Set(['poteto-agent'])), {
    mode: 'prompt-fallback',
    reason: 'host-preset-missing',
  })
})

test('preset policy: 宿主预设列表解析（broken 隔离）与 mixed 快照', () => {
  const parsed = collectHostPresets([
    { id: 'poteto-agent' },
    { id: 'comment-sicko', broken: 'mount failed' },
    { id: 'pstack-readonly', broken: null },
    { id: '' },
    null,
    { id: 42 },
  ])
  assert.deepEqual([...parsed.ids].sort(), ['poteto-agent', 'pstack-readonly'])
  assert.deepEqual([...parsed.broken], ['comment-sicko'])
  assert.deepEqual(collectHostPresets('bad'), { ids: new Set(), broken: new Set() })
  const snap = buildPresetStatus(provider(), parsed.ids, parsed.broken)
  assert.equal(snap.strategy, 'mixed')
  assert.equal(snap.reason, 'partial')
  assert.deepEqual(snap.nativePresets, ['poteto-agent', 'pstack-readonly'])
  assert.deepEqual(snap.promptFallbackPresets, ['comment-sicko'])
  assert.deepEqual(snap.brokenHostPresets, ['comment-sicko'])
  const full = buildPresetStatus(provider(), allPresets)
  assert.equal(full.strategy, 'native')
  assert.equal(full.reason, 'native-ready')
  const fork = buildPresetStatus(provider({ supportsAgentPreset: false, inheritsParentContext: true }), new Set())
  assert.equal(fork.strategy, 'prompt-fallback')
  assert.equal(fork.reason, 'provider-lacks-agentPreset')
})

function makeAdapter(opts = {}) {
  const calls = []
  const listCalls = { n: 0 }
  const providerObj = opts.provider ?? {
    name: 'spawn',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
  }
  const svc = {
    getProvider: (n) => (n === providerObj.name ? providerObj : undefined),
    startActivation: async (spec) => {
      calls.push(spec)
      return { childId: 'child-n', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }) }
    },
  }
  const agentPresets =
    opts.agentPresets === undefined
      ? {
          list: async () => {
            listCalls.n += 1
            return opts.hostRows ?? [{ id: 'poteto-agent' }, { id: 'comment-sicko' }, { id: 'pstack-readonly' }]
          },
        }
      : opts.agentPresets
  const services = { subagents: svc, ...(agentPresets ? { agentPresets } : {}) }
  const adapter = new HostSubagentAdapter({ get: (n) => services[n] }, { readSkillPrompt: async () => 'SKILL' }, logger)
  return { adapter, calls, listCalls }
}

test('HostSubagentAdapter: 原生预设就绪时传 agentPreset 且跳过前缀；缓存 TTL 生效', async () => {
  const { adapter, calls, listCalls } = makeAdapter()
  const base = { parentAgent: { id: 'p' }, parentSessionId: 's', prompt: 'raw task', label: 'Worker', maxDepth: 2 }
  const h1 = await adapter.start({ ...base, agentPreset: 'poteto-agent' })
  assert.equal(calls[0].agentPreset, 'poteto-agent')
  assert.equal(calls[0].prompt[0].text, 'raw task')
  assert.equal(h1.presetMode, 'native')
  assert.equal(h1.presetReason, 'native')
  const h2 = await adapter.start({ ...base, agentPreset: 'comment-sicko' })
  assert.equal(calls[1].agentPreset, 'comment-sicko')
  assert.equal(calls[1].prompt[0].text, 'raw task')
  assert.equal(h2.presetMode, 'native')
  assert.equal(listCalls.n, 1, 'TTL 内复用宿主预设缓存')
  const snap = adapter.presetStatus()
  assert.equal(snap.provider, 'spawn')
  assert.equal(snap.strategy, 'native')
  assert.deepEqual(snap.hostPresets, ['comment-sicko', 'poteto-agent', 'pstack-readonly'])
  await h1.result
  await h2.result
})

test('HostSubagentAdapter: 兼容边界——继承父上下文 / 未注册预设 / 损坏预设 / fork 均降级 prompt 前缀并标注', async () => {
  // spawn 声明 agentPreset 但继承父上下文：不传宿主 agentPreset
  const inherited = makeAdapter({
    provider: {
      name: 'spawn',
      continuable: true,
      inheritsParentContext: true,
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    },
  })
  const h = await inherited.adapter.start({
    parentAgent: {},
    parentSessionId: 's',
    prompt: 'task',
    agentPreset: 'poteto-agent',
    label: 'A',
  })
  assert.equal('agentPreset' in inherited.calls[0], false)
  assert.ok(inherited.calls[0].prompt[0].text.includes('SKILL') && inherited.calls[0].prompt[0].text.endsWith('task'))
  assert.equal(h.presetMode, 'prompt-fallback')
  assert.equal(h.presetReason, 'provider-inherits-parent-context')
  await h.result

  // 宿主只注册 poteto-agent，且 comment-sicko 损坏 -> comment 回退
  const partial = makeAdapter({
    hostRows: [{ id: 'poteto-agent' }, { id: 'comment-sicko', broken: 'mount error' }, { id: 'pstack-readonly' }],
  })
  const h2 = await partial.adapter.start({
    parentAgent: {},
    parentSessionId: 's',
    prompt: 'task',
    agentPreset: 'comment-sicko',
    label: 'B',
  })
  assert.equal('agentPreset' in partial.calls[0], false)
  assert.equal(h2.presetMode, 'prompt-fallback')
  assert.equal(h2.presetReason, 'host-preset-missing')
  assert.equal(partial.adapter.presetStatus().strategy, 'mixed')
  assert.deepEqual(partial.adapter.presetStatus().brokenHostPresets, ['comment-sicko'])
  await h2.result

  // 真实 0.3.0-rc.5 fork：capabilities.agentPreset=false
  const fork = makeAdapter({
    provider: {
      name: 'fork',
      continuable: true,
      inheritsParentContext: true,
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
    },
  })
  const h3 = await fork.adapter.start({ parentAgent: {}, parentSessionId: 's', prompt: 'task', agentPreset: 'pstack-readonly', label: 'C' })
  assert.equal('agentPreset' in fork.calls[0], false)
  assert.ok(fork.calls[0].prompt[0].text.includes('pstack-readonly'))
  assert.equal(h3.presetMode, 'prompt-fallback')
  assert.equal(h3.presetReason, 'provider-lacks-agentPreset')
  assert.equal(fork.adapter.presetStatus().strategy, 'prompt-fallback')
  assert.equal(fork.adapter.presetStatus().reason, 'provider-lacks-agentPreset')
  await h3.result

  // 宿主无 agentPresets 服务：安全降级且不抛出
  const missing = new HostSubagentAdapter(
    {
      get: (n) =>
        n === 'subagents'
          ? {
              getProvider: () => ({
                name: 'spawn',
                inheritsParentContext: false,
                capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
              }),
              startActivation: async () => ({ childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [] }) }),
            }
          : undefined,
    },
    { readSkillPrompt: async () => null },
    logger,
  )
  await missing.refreshPresetStatus(true)
  assert.equal(missing.presetStatus().reason, 'host-preset-registry-empty')
  assert.equal(missing.presetStatus().strategy, 'prompt-fallback')
})

test('DelegationService 透传 handle 的 presetMode/presetReason 到 outcome 与日志', async () => {
  const logs = []
  const obs = { increment() {}, recordError() {} }
  const picked = { kind: 'route', provider: 'anthropic', model: 'claude-a', effort: 'high', baseEffort: 'xhigh', vendor: 'anthropic' }
  const roles = {
    resolve: async () => ({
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
      },
    }),
  }
  const subagents = {
    available: () => true,
    capacityOf: () => undefined,
    start: async () => ({
      childId: 'c1',
      result: Promise.resolve({ ok: true, output: 'done', summary: 'ok', stopReason: 'completed' }),
      presetMode: 'prompt-fallback',
      presetReason: 'provider-lacks-agentPreset',
    }),
    interrupt: async () => true,
  }
  const clock = new FakeClock()
  const svc = new DelegationService({
    subagents,
    roles,
    workflow: { recordError() {} },
    observability: obs,
    clock,
    logger: { debug() {}, info: (e, d) => logs.push([e, d]), warn() {}, error() {} },
    settings: () => normalizeSettings({}).settings,
  })
  const res = await svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', preset: 'poteto-agent' })
  assert.equal(res.ok, true)
  assert.equal(res.value.presetMode, 'prompt-fallback')
  assert.equal(res.value.presetReason, 'provider-lacks-agentPreset')
  assert.equal(logs.find(([e]) => e === 'delegate.started')[1].presetMode, 'prompt-fallback')
  await svc.dispose()
})
