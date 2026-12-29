import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { checkSchemaSubset, fakeCtx, fakeToolsRegistry } from './helpers/host-fakes.mjs'

const { TOOL_OUTPUT_SCHEMA, toHostTool, toolOk, guardToolSpecsForReadOnly, registerToolSpecs } = await import(
  new URL('../dist/host/tools/shared.js', import.meta.url).href
)
const { buildToolSpecs, TOOL_NAMES } = await import(new URL('../dist/host/tools/index.js', import.meta.url).href)
const { registerEffect, toDisposer } = await import(new URL('../dist/host/effect.js', import.meta.url).href)
test('host schema subset: 全部 7 个工具定义与输出 schema 符合宿主 0.3.0-rc.5 enforced subset', async () => {
  const noop = () => {}
  const specs = buildToolSpecs({
    roles: { resolveAll: noop, resolve: noop, snapshotInfo: noop },
    catalog: { listRoutes: noop, resolveDetail: noop, resolvePolicy: noop, snapshot: noop },
    delegation: { delegate: noop, interrupt: noop, list: noop },
    workflow: { status: noop, setMode: noop, resetForCompact: noop },
    scripts: { listJobs: noop },
    settings: () => ({
      skillsEnabled: true,
      skillsRank: 600,
      rolesEnabled: true,
      delegate: { enabled: true, maxActivePerParent: 6, maxDepth: 2, defaultAgentPreset: 'general' },
      workflow: { enabled: true, defaultMode: 'off', maxRemindersPerSession: 8, firstTurns: 6, firstUsagePercent: 35, intervalTurns: 4 },
      scripts: { enabled: true, timeoutMs: 120000, allow: null },
      uiEnabled: true,
      logLevel: 'info',
      degradeOnCatalogFailure: true,
    }),
  })
  assert.deepEqual(specs.map((s) => s.name).sort(), [...TOOL_NAMES].sort())
  assert.equal(specs.length, 7)
  checkSchemaSubset(TOOL_OUTPUT_SCHEMA, 'TOOL_OUTPUT_SCHEMA')
  const reg = fakeToolsRegistry()
  const c = fakeCtx()
  const n = registerToolSpecs(reg, specs, c.ctx)
  assert.equal(n, 7)
  assert.equal(reg.map.size, 7)
  for (const name of TOOL_NAMES) assert.ok(reg.map.has(name), `缺少工具 ${name}`)
  // 只读工具声明 isConcurrencySafe 函数；变更工具不声明（宿主按默认串行）
  for (const spec of specs) {
    const def = reg.map.get(spec.name)
    if (spec.readOnly) {
      assert.equal(typeof def.isConcurrencySafe, 'function')
      assert.equal(def.isConcurrencySafe({}), true)
    } else assert.equal('isConcurrencySafe' in def, false)
  }
})

test('toHostTool: 输出包裹、异常归一、恶意返回兜底、render 文本块', async () => {
  const defOk = toHostTool({
    name: 'demo_ok',
    description: 'd',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    readOnly: true,
    async execute(args, exec) {
      assert.deepEqual(args, {})
      assert.deepEqual(exec, {})
      return { ok: true, text: 'hello', extra: undefined, n: 1 }
    },
  })
  assert.equal(typeof defOk.isConcurrencySafe, 'function')
  const val = await defOk.execute('not-object', null)
  assert.equal(val.text, 'hello')
  assert.equal(val.n, 1)
  assert.equal('extra' in val, false, 'compactJson 移除 undefined')
  assert.deepEqual(defOk.output.render({}, val), [{ type: 'text', text: 'hello' }])
  assert.equal(JSON.parse(defOk.output.render({}, { a: 1 })[0].text).a, 1)

  const defThrow = toHostTool({
    name: 'demo_throw',
    description: 'd',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      throw new Error('boom api_key=sk-1234567890abcdef')
    },
  })
  const err = await defThrow.execute({}, {})
  assert.equal(err.ok, false)
  assert.equal(err.code, 'PSTACK_INTERNAL')
  assert.equal(typeof err.text, 'string')
  assert.ok(!err.text.includes('sk-1234567890abcdef'), '错误文本脱敏')
  assert.equal('isConcurrencySafe' in defThrow, false)

  const defNoText = toHostTool({
    name: 'demo_notext',
    description: 'd',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { ok: true }
    },
  })
  const fixed = await defNoText.execute({}, {})
  assert.equal(typeof fixed.text, 'string')
  assert.equal(JSON.parse(fixed.text).ok, true)
  const defBad = toHostTool({
    name: 'demo_bad',
    description: 'd',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return 'oops'
    },
  })
  const badOut = await defBad.execute({}, {})
  assert.equal(typeof badOut.text, 'string')
  assert.equal(badOut.text, '{}')
})

test('registerEffect / toDisposer: Cordis effect 抛错不二次执行 fn；幂等清理', () => {
  let ran = 0
  const c1 = fakeCtx({}, { effectThrows: true })
  const r = registerEffect(
    c1.ctx,
    () => {
      ran++
      return () => {}
    },
    'x',
  )
  assert.equal(r, undefined)
  assert.equal(ran, 0, 'effect 失败不得回退二次执行注册体')
  const c2 = fakeCtx()
  const value = registerEffect(c2.ctx, () => ({ ok: 1 }), 'x')
  assert.equal(typeof value.dispose, 'function', 'Cordis 路径返回 effect Disposable')
  assert.equal(c2.effectDisposers.length, 1)
  let innerDisposed = 0
  const d2 = registerEffect(
    c2.ctx,
    () => () => {
      innerDisposed++
    },
    'x',
  )
  d2.dispose()
  assert.equal(innerDisposed, 1)

  let d = 0
  const dispose = toDisposer(() => {
    d++
  })
  dispose()
  dispose()
  dispose()
  assert.equal(d, 1, '幂等')
  let ev = 0
  const disposeObj = toDisposer({
    dispose() {
      ev++
    },
  })
  disposeObj()
  disposeObj()
  assert.equal(ev, 1)
  const noCtx = registerEffect(undefined, () => 42, 'x')
  assert.equal(noCtx, 42)
  assert.equal(
    registerEffect(
      undefined,
      () => {
        throw new Error('x')
      },
      'x',
    ),
    undefined,
  )
})

test('registerToolSpecs: 单项注册失败隔离，不拖垮其余工具，计数/回调准确', () => {
  const specs = [
    {
      name: 'a',
      description: 'a',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      execute: async () => toolOk('a'),
    },
    {
      name: 'bad',
      description: 'b',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => toolOk('b'),
    },
    {
      name: 'c',
      description: 'c',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      execute: async () => toolOk('c'),
    },
  ]
  const failed = []
  const reg = fakeToolsRegistry()
  const orig = reg.register.bind(reg)
  reg.register = (def) => {
    if (def.name === 'bad') throw new Error('invalid schema')
    return orig(def)
  }
  const c = fakeCtx()
  const n = registerToolSpecs(reg, specs, c.ctx, (name) => failed.push(name))
  assert.equal(n, 2)
  assert.deepEqual(failed, ['bad'])
  assert.deepEqual([...reg.map.keys()].sort(), ['a', 'c'])
})

test('只读降级：guardToolSpecsForReadOnly 仅放行 readOnly 工具，变更工具返回 PSTACK_HOST_UNSUPPORTED', async () => {
  const reason = '宿主 0.2.0 低于最低要求 0.3.0-rc.5；插件只读降级'
  const specs = [
    {
      name: 'ro',
      description: 'r',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      execute: async () => toolOk('ro-ok'),
    },
    {
      name: 'rw',
      description: 'w',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => toolOk('rw-ok'),
    },
  ]
  const guarded = guardToolSpecsForReadOnly(specs, reason)
  assert.equal(guarded[0], specs[0], 'readOnly 原样保留')
  assert.equal((await guarded[0].execute({}, {})).ok, true)
  const denied = await guarded[1].execute({}, {})
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'PSTACK_HOST_UNSUPPORTED')
  assert.ok(denied.text.includes(reason))
  assert.equal(guardToolSpecsForReadOnly([], reason).length, 0)
})
