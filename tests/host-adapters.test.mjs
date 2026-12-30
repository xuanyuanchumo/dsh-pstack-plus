import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectAsarVersion, HostProbe } from '../dist/host/compat/probe.js'
import { HostCatalogAdapter } from '../dist/host/adapters/llm.js'
import { HostSubagentAdapter } from '../dist/host/adapters/subagent.js'
import { HostProcessPort } from '../dist/host/adapters/process.js'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const ctxOf = (services) => ({ get: (n) => services[n] })

function buildAsar(pkg) {
  const json = Buffer.from(
    JSON.stringify({ files: { 'package.json': { size: Buffer.byteLength(JSON.stringify(pkg)), offset: '0' } } }),
    'utf8',
  )
  const pad = (4 - ((8 + json.length) % 4)) % 4
  const headerPickleSize = 8 + json.length + pad
  const head = Buffer.alloc(16)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(headerPickleSize, 4)
  head.writeUInt32LE(4 + json.length + pad, 8)
  head.writeUInt32LE(json.length, 12)
  const data = Buffer.from(JSON.stringify(pkg), 'utf8')
  return Buffer.concat([head, json, Buffer.alloc(pad), data])
}

test('probe: detectAsarVersion walks install layout and handles nested runtime path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psp-asar-'))
  try {
    await mkdir(join(root, 'resources', 'runtime', 'node', 'bin'), { recursive: true })
    await writeFile(join(root, 'resources', 'app.asar'), buildAsar({ name: '@deepseek-ai/dsh-desktop', version: '0.3.0-rc.5' }))
    assert.equal(detectAsarVersion(join(root, 'DeepSeek Harness.exe')), '0.3.0-rc.5')
    assert.equal(detectAsarVersion(join(root, 'resources', 'runtime', 'node', 'bin', 'node.exe')), '0.3.0-rc.5')
    // 非 DSH 的 app.asar 不误报
    const other = await mkdtemp(join(tmpdir(), 'psp-asar-other-'))
    try {
      await mkdir(join(other, 'resources'), { recursive: true })
      await writeFile(join(other, 'resources', 'app.asar'), buildAsar({ name: 'some-other-app', version: '1.2.3' }))
      assert.equal(detectAsarVersion(join(other, 'app.exe')), null)
    } finally {
      await rm(other, { recursive: true, force: true })
    }
    assert.equal(detectAsarVersion(join(tmpdir(), `psp-no-install-${process.pid}`, 'bin', 'nothing.exe')), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('probe: capabilities, refresh, which cache and summary are failure-safe', async () => {
  const services = {}
  const probe = new HostProbe({ get: (n) => services[n], hostVersion: '0.3.0-test' })
  assert.equal(probe.hostVersion, '0.3.0-test')
  assert.equal(probe.capabilities.tools, false)
  assert.equal(probe.capabilities.forkProvider, false)

  services.tools = { register() {} }
  services.commands = { register() {} }
  services.skills = { registerProvider() {} }
  services.systemPrompt = { context() {} }
  services.llm = { listProviders() {} }
  services.subagents = { startActivation() {}, getProvider: (n) => (n === 'fork' ? { name: 'fork' } : undefined) }
  services.webServer = { register() {} }
  const caps = probe.refreshCapabilities()
  assert.equal(caps.tools, true)
  assert.equal(caps.forkProvider, true)
  assert.equal(caps.agentPresets, false)
  assert.equal(caps.webServer, true)
  services.subagents.getProvider = () => {
    throw new Error('gone')
  }
  assert.equal(probe.refreshCapabilities().forkProvider, false)

  const nodeWhich = await probe.which('node')
  assert.equal(nodeWhich.found, true)
  assert.equal(nodeWhich.version, process.version)
  assert.equal(probe.whichSync('node'), nodeWhich.path)
  probe.invalidateWhich()
  assert.equal(probe.whichSync('definitely-not-a-real-tool'), undefined)
  const ghWhich = await probe.which('gh')
  assert.equal(typeof ghWhich.found, 'boolean')
  if (ghWhich.found) assert.equal(typeof ghWhich.path, 'string')
  // 非白名单工具名不探测
  assert.deepEqual(await probe.which('rm'), { found: false })

  probe.setCapability('custom', true)
  probe.presetsRegistered = ['general']
  const sum = probe.summary()
  assert.equal(sum.pluginVersion, '0.10.0')
  assert.equal(sum.hostVersion, '0.3.0-test')
  assert.equal(sum.capabilities.custom, true)
  assert.deepEqual(sum.presetsRegistered, ['general'])
  const ctx = { get: (n) => services[n], dshVersion: '4.5.6' }
  assert.equal(new HostProbe(ctx).hostVersion, '4.5.6')
})

test('llm adapter: policy sanitization, providers/models/detail mapping and errors', async () => {
  const llm = {
    listProviders: async () => [{ id: 'anthropic', name: 'Anthropic' }, { id: '' }, null, { id: 'openai' }],
    listModels: async (pid) =>
      pid === 'anthropic'
        ? [{ id: 'claude-a', name: 'Claude A', description: 'desc', vendor: 'anthropic' }, { id: 2 }, null]
        : [{ id: 'gpt-1' }],
    resolveModelInfo: async (_p, m) =>
      m === 'claude-a'
        ? {
            vendor: 'anthropic',
            reasoning: { efforts: [{ id: 'low' }, 'medium', { id: 'low' }, { name: 'no-id' }], defaultEffort: 'low' },
            context: { contextWindow: 200000 },
          }
        : { reasoning: { efforts: [] } },
  }
  let policyImpl = () => ({
    allowedRoutes: () => [
      { provider: 'anthropic', model: 'claude-a', effort: 'high' },
      { provider: 'bad' },
      null,
      { provider: 'p', model: 'm', effort: '' },
    ],
    defaultRoute: () => ({ provider: 'anthropic', model: 'claude-a' }),
  })
  const sel = {
    allowedRoutes: () => policyImpl().allowedRoutes(),
    defaultRoute: () => policyImpl().defaultRoute(),
  }
  let services = { llm, subagentModelSelection: sel }
  const adapter = new HostCatalogAdapter({ get: (n) => services[n] })
  assert.equal(adapter.available(), true)
  const pol = await adapter.policy()
  assert.deepEqual(pol.allowedRoutes, [
    { provider: 'anthropic', model: 'claude-a', effort: 'high' },
    { provider: 'p', model: 'm' },
  ])
  assert.deepEqual(pol.defaultRoute, { provider: 'anthropic', model: 'claude-a' })
  assert.deepEqual(await adapter.providers(), [
    { id: 'anthropic', name: 'Anthropic' },
    { id: 'openai', name: 'openai' },
  ])
  assert.deepEqual(await adapter.models('anthropic'), [{ id: 'claude-a', name: 'Claude A', description: 'desc', vendor: 'anthropic' }])
  assert.deepEqual(await adapter.detail('anthropic', 'claude-a'), {
    efforts: ['low', 'medium'],
    defaultEffort: 'low',
    vendor: 'anthropic',
    contextWindow: 200000,
  })
  assert.deepEqual(await adapter.detail('anthropic', 'plain'), { efforts: [] })

  // policy 异常不吞（由 ModelCatalogService 统一转 unavailable）
  policyImpl = () => {
    throw new Error('INVALID_MODEL_SELECTION_SETTINGS')
  }
  await assert.rejects(() => adapter.policy(), /INVALID_MODEL_SELECTION_SETTINGS/)
  // 无 selection 服务 → 空策略
  services = { llm }
  assert.deepEqual(await adapter.policy(), {})
  // 无 llm → unavailable + 抛错
  services = {}
  assert.equal(adapter.available(), false)
  await assert.rejects(() => adapter.providers(), /llm service unavailable/)
  await assert.rejects(() => adapter.models('x'), /llm service unavailable/)
  await assert.rejects(() => adapter.detail('x', 'y'), /llm service unavailable/)
})

test('prompt adapter: preset prefixes', async () => {
  const { applyPresetPrefix } = await import('../dist/host/adapters/prompt.js')
  const port = { readSkillPrompt: async (name) => (name === 'poteto-mode' ? 'POTETO SKILL' : null) }
  assert.equal((await applyPresetPrefix('general', 'task', port)).prompt, 'task')
  const ro = await applyPresetPrefix('pstack-readonly', 'task', port)
  assert.ok(ro.prompt.includes('pstack-readonly') && ro.prompt.endsWith('task'))
  const cs = await applyPresetPrefix('comment-sicko', 'task', port)
  assert.equal(cs.fallback, true)
  assert.ok(cs.prompt.includes('ruthless code reviewer') && cs.prompt.endsWith('task'))
  const pt = await applyPresetPrefix('poteto-agent', 'task', port)
  assert.equal(pt.fallback, false)
  assert.ok(pt.prompt.includes('POTETO SKILL') && pt.prompt.endsWith('task'))
  const personaPort = { readSkillPrompt: async () => null, readAgentPersona: async () => ({ content: 'CUSTOM PERSONA' }) }
  assert.ok((await applyPresetPrefix('comment-sicko', 'task', personaPort)).prompt.startsWith('CUSTOM PERSONA'))
  // 读取抛错时降级不阻塞
  const brokenPort = {
    readSkillPrompt: async () => {
      throw new Error('io')
    },
  }
  const deg = await applyPresetPrefix('poteto-agent', 'task', brokenPort)
  assert.ok(deg.prompt.endsWith('task'))
})

test('subagent adapter: local provider spec, result mapping, cleanup on settle', async () => {
  const calls = { start: [], interrupt: [] }
  let resultResolver
  const provider = {
    name: 'fork',
    continuable: true,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: true },
  }
  const svc = {
    getProvider: (n) => (n === 'fork' ? provider : undefined),
    startActivation: async (spec) => {
      calls.start.push(spec)
      return {
        childId: 'child-1',
        runId: 'run-1',
        name: 'kid',
        result: new Promise((r) => {
          resultResolver = r
        }),
      }
    },
    capacityOf: () => ({ running: 1, limit: 5 }),
    interrupt: (id, auth) => {
      calls.interrupt.push({ id, auth })
    },
  }
  const adapter = new HostSubagentAdapter(ctxOf({ subagents: svc }), { readSkillPrompt: async () => 'POTETO SKILL' }, logger)
  assert.equal(adapter.available(), true)
  assert.deepEqual(adapter.capacityOf({}), { limit: 5, active: 1 })
  const parent = { id: 'p1' }
  const handle = await adapter.start({
    parentAgent: parent,
    parentSessionId: 's1',
    prompt: 'do task',
    agentPreset: 'poteto-agent',
    label: 'Bug Fix 1',
    agentOptions: { provider: 'anthropic', model: 'claude-a', reasoningEffort: 'high' },
    maxDepth: 99,
    timeoutMs: 1000,
  })
  const spec = calls.start[0]
  assert.equal(spec.provider, 'fork')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.name, 'bug-fix-1')
  assert.equal(spec.label, 'Bug Fix 1')
  assert.equal(spec.parent, parent)
  assert.ok(spec.prompt[0].text.includes('POTETO SKILL') && spec.prompt[0].text.includes('do task'))
  assert.deepEqual(spec.agentOptions, { provider: 'anthropic', model: 'claude-a', reasoningEffort: 'high' })
  assert.equal(spec.maxDepth, 4)
  assert.equal('agentPreset' in spec, false)
  assert.equal(handle.childId, 'child-1')
  assert.equal(adapter.knownCount(), 1)
  resultResolver({
    stopReason: 'completed',
    output: [
      { type: 'text', text: 'hello token=sk-abcdef1234567890' },
      { type: 'json', value: { ok: true } },
    ],
  })
  const res = await handle.result
  assert.equal(res.ok, true)
  assert.ok(res.output.includes('hello') && res.output.includes('{"ok":true}'))
  assert.ok(!res.output.includes('sk-abcdef1234567890'))
  assert.equal(res.summary.length > 0, true)
  await new Promise((r) => setImmediate(r))
  assert.equal(adapter.knownCount(), 0, 'result settle 后移除 knownChildren')
  assert.equal(await adapter.interrupt('child-x', parent), true)
  assert.deepEqual(calls.interrupt[0], { id: 'child-x', auth: { kind: 'ancestor', agent: parent } })
  assert.equal(await adapter.interrupt('child-y', null), false)
})

test('process adapter: real spawn pipe collection and killTree', async () => {
  const port = new HostProcessPort()
  const dir = await mkdtemp(join(tmpdir(), 'psp-proc-'))
  try {
    const out = []
    const code = await new Promise((resolve, reject) => {
      const p = port.spawn(process.execPath, ['-e', 'process.stdout.write("hello");process.stderr.write("warn");process.exit(0)'], {
        cwd: dir,
        env: process.env,
      })
      p.stdout?.on('data', (c) => out.push(Buffer.from(c).toString('utf8')))
      p.on('error', reject)
      p.on('close', (c) => resolve(c))
    })
    assert.equal(code, 0)
    assert.ok(out.join('').includes('hello'))

    const err = await new Promise((resolve) => {
      const p = port.spawn('definitely-no-such-binary-psp', [], { cwd: dir, env: process.env })
      p.on('error', (e) => resolve(e))
      p.on('close', () => resolve(null))
    })
    assert.ok(err && typeof err.code === 'string')

    const closed = new Promise((resolve) => {
      const p = port.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: dir, env: process.env })
      p.on('error', () => resolve(-1))
      p.on('close', (c, sig) => resolve({ c, sig, pid: p.pid }))
      setTimeout(() => port.killTree(p), 150)
    })
    const end = await closed
    assert.ok(end && typeof end === 'object')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
