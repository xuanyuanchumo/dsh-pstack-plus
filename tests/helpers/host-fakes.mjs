import assert from 'node:assert/strict'
/** 宿主 surface 测试共用假件（不参与 Vitest 测试收集）。 */
/** 复刻宿主 enforced JSON Schema subset 静态检查（与 dsh-tools/src/json-schema.ts 一致）。 */
export function checkSchemaSubset(node, path = '$') {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path}: 必须是对象`)
  const CONSTRAINT = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const'])
  const ANNOTATION = new Set(['description', 'title', 'default', 'examples'])
  for (const k of Object.keys(node)) {
    assert.ok(CONSTRAINT.has(k) || ANNOTATION.has(k), `${path}: 宿主不支持的 schema 关键字 ${k}`)
  }
  const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
  if (node.type !== undefined) {
    assert.ok(TYPES.has(node.type), `${path}: 非法 type ${node.type}`)
    if (node.oneOf !== undefined) throw new Error(`${path}: type 与 oneOf 互斥`)
  }
  if (node.oneOf !== undefined) {
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${path}: oneOf 至少两个分支`)
    for (const [i, b] of node.oneOf.entries()) checkSchemaSubset(b, `${path}.oneOf[${i}]`)
  }
  if (node.properties !== undefined) {
    assert.equal(node.type, 'object', `${path}: properties 仅限 object`)
    assert.ok(node.properties && typeof node.properties === 'object')
    for (const [k, v] of Object.entries(node.properties)) checkSchemaSubset(v, `${path}.properties.${k}`)
  }
  if (node.required !== undefined) {
    assert.equal(node.type, 'object', `${path}: required 仅限 object`)
    for (const name of node.required)
      assert.ok(Object.hasOwn(node.properties ?? {}, name), `${path}: required 未在 properties 声明 ${name}`)
  }
  if (node.additionalProperties !== undefined) {
    assert.equal(node.type, 'object', `${path}: additionalProperties 仅限 object`)
    assert.equal(typeof node.additionalProperties, 'boolean', `${path}: additionalProperties 必须布尔`)
  }
  if (node.items !== undefined) {
    assert.equal(node.type, 'array', `${path}: items 仅限 array`)
    checkSchemaSubset(node.items, `${path}.items`)
  }
  if (node.enum !== undefined) {
    assert.ok(Array.isArray(node.enum) && node.enum.length > 0, `${path}: enum 非空数组`)
    for (const v of node.enum) assert.ok(v === null || ['string', 'number', 'boolean'].includes(typeof v), `${path}: enum 必须标量`)
  }
  if (node.const !== undefined)
    assert.ok(node.const === null || ['string', 'number', 'boolean'].includes(typeof node.const), `${path}: const 必须标量`)
}

/** 假 Cordis Context：get/on/effect 最小语义；effect 返回 Disposable 并跟踪清理。 */
export function fakeCtx(services = {}, opts = {}) {
  const listeners = new Map()
  const effectDisposers = []
  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (opts.onThrows) throw new Error('on failed')
      const arr = listeners.get(event) ?? []
      arr.push(fn)
      listeners.set(event, arr)
      const off = () => {
        const cur = listeners.get(event) ?? []
        const i = cur.indexOf(fn)
        if (i >= 0) cur.splice(i, 1)
      }
      return off
    },
    effect: (fn) => {
      if (opts.effectThrows) throw new Error('fiber disposed')
      const ret = fn()
      const d = {
        disposed: 0,
        dispose() {
          d.disposed++
          if (typeof ret === 'function') ret()
          else if (ret && typeof ret.dispose === 'function') ret.dispose()
        },
      }
      effectDisposers.push(d)
      return d
    },
  }
  return {
    ctx,
    listeners,
    effectDisposers,
    async emit(event, ...args) {
      const arr = [...(listeners.get(event) ?? [])]
      let last = args
      for (const fn of arr) last = await fn(...args)
      return last
    },
  }
}

export function fakeToolsRegistry() {
  const map = new Map()
  const calls = []
  return {
    map,
    calls,
    register(def) {
      calls.push(def)
      // 复刻宿主校验：isConcurrencySafe 必须是函数（布尔会被 pipeline 直接调用崩）
      if ('isConcurrencySafe' in def) assert.equal(typeof def.isConcurrencySafe, 'function', 'isConcurrencySafe 必须为函数')
      assert.ok(/^[a-zA-Z0-9_-]{1,64}$/.test(def.name), `非法工具名 ${def.name}`)
      assert.ok(typeof def.description === 'string' && def.description.length > 0)
      checkSchemaSubset(def.parameters, `${def.name}.parameters`)
      assert.equal(def.parameters.type, 'object', '工具参数根必须为 object')
      checkSchemaSubset(def.output.schema, `${def.name}.output.schema`)
      assert.equal(def.output.schema.type, 'object')
      assert.equal(typeof def.output.render, 'function')
      assert.equal(typeof def.execute, 'function')
      if (map.has(def.name)) throw new Error(`duplicate tool ${def.name}`)
      map.set(def.name, def)
      return () => {
        map.delete(def.name)
      }
    },
  }
}
