import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import {
  installRemoteService,
  normalizeRemotePath,
  PstackRemoteService,
  REMOTE_METHODS_KEY,
  REMOTE_NAMESPACE,
  REMOTE_SERVICE_KEY,
} from '../dist/host/remote-service.js'

function setup(over = {}) {
  const calls = []
  const info = { enabled: true, readOnly: undefined, now: 1000, logs: [] }
  const api = {
    async handle(req) {
      calls.push(req)
      if (over.fail) throw new Error('boom')
      return { status: 200, envelope: { ok: true, data: { path: req.path, method: req.method, body: req.body ?? null } } }
    },
  }
  const provided = []
  const ctx = {
    reflect: {
      provide(name, value) {
        provided.push({ name, value })
        return () => {
          provided.push({ disposed: name })
        }
      },
    },
  }
  const reg = installRemoteService(ctx, api, {
    isEnabled: () => info.enabled,
    readOnlyReason: () => info.readOnly,
    clock: { now: () => info.now },
    log: (level, event, data) => {
      info.logs.push({ level, event, data })
    },
  })
  return { calls, info, provided, ctx, api, reg }
}

function methodsOf(service) {
  const proto = Object.getPrototypeOf(service)
  const desc = Object.getOwnPropertyDescriptor(proto, REMOTE_METHODS_KEY)
  return desc?.value
}

test('normalizeRemotePath: whitelist, skill decoding and traversal rejection', () => {
  assert.deepEqual(normalizeRemotePath('/'), { ok: true, value: '/' })
  assert.deepEqual(normalizeRemotePath('/summary/'), { ok: true, value: '/summary' })
  assert.deepEqual(normalizeRemotePath('/skills/setup-pstack'), { ok: true, value: '/skills/setup-pstack' })
  assert.deepEqual(normalizeRemotePath('/skills/setup%2Dpstack'), { ok: true, value: '/skills/setup-pstack' })
  for (const bad of [
    'summary',
    '/summary?x=1',
    '/summary#a',
    '/skills/a/b',
    '/skills/..%2Fsecret',
    '/skills/UPPER',
    '/admin',
    '\\summary',
    '/a b',
    '',
    42,
    null,
  ]) {
    assert.equal(normalizeRemotePath(bad).ok, false, `expected reject: ${String(bad)}`)
  }
})

test('installRemoteService: Cordis reflect.register + Typert 方法标记与元数据', () => {
  const { provided, reg } = setup()
  assert.ok(reg)
  assert.equal(reg.serviceKey, REMOTE_SERVICE_KEY)
  assert.equal(reg.namespace, REMOTE_NAMESPACE)
  assert.equal(provided.length, 1)
  assert.equal(provided[0].name, 'pstackPlus')
  assert.equal(provided[0].value, reg.service)
  assert.equal(reg.service.typertRemote.service, reg.service)
  assert.equal(reg.service.typertRemote.serviceKey, 'pstackPlus')
  assert.equal(reg.service.typertRemote.namespace, 'pstackPlus')
  const desc = methodsOf(reg.service)
  assert.equal(desc.version, 1)
  assert.deepEqual(
    desc.methods.map((m) => m.method),
    ['read', 'write'],
  )
  assert.deepEqual(
    desc.methods.map((m) => m.invocation.kind),
    ['direct', 'direct'],
  )
  // 原型方法为单参数普通方法，供 Gateway SRC 参数名绑定
  assert.equal(typeof PstackRemoteService.prototype.read, 'function')
  assert.equal(typeof PstackRemoteService.prototype.write, 'function')
  assert.match(PstackRemoteService.prototype.read.toString(), /^async read\(input\)/)
  reg.dispose()
  reg.dispose()
  assert.equal(provided.filter((p) => p.disposed === 'pstackPlus').length, 1)
})

test('read/write: 白名单路由映射、query/body 校验与 JSON 规范化', async () => {
  const { calls, reg } = setup()
  const s = reg.service
  const read = await s.read({ route: '/workflow', query: { session_id: 'sess-1' } })
  assert.equal(read.status, 200)
  assert.equal(read.envelope.ok, true)
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/workflow', query: { session_id: 'sess-1' } })
  const skill = await s.read({ route: '/skills/setup%2Dpstack' })
  assert.equal(skill.envelope.ok, true)
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/skills/setup-pstack', query: {} })
  const write = await s.write({ route: '/roles', body: { expectedRevision: 'abcd1234', budget: 'large', roles: {} } })
  assert.equal(write.envelope.ok, true)
  assert.deepEqual(calls.at(-1), { method: 'PUT', path: '/roles', body: { expectedRevision: 'abcd1234', budget: 'large', roles: {} } })
  const reset = await s.write({ route: '/roles/reset', body: {} })
  assert.equal(reset.envelope.ok, true)
  assert.equal(calls.at(-1).method, 'POST')

  const badReads = [
    { route: '/roles', query: { bad_key: 1 } },
    { route: '/roles', query: { x: 'y'.repeat(600) } },
    { route: '/roles', query: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'v'])) },
    { route: '/roles/extra' },
    null,
    [],
  ]
  for (const input of badReads) {
    const res = await s.read(input)
    assert.equal(res.status, 400)
    assert.equal(res.envelope.error?.code, 'PSTACK_ARG_INVALID')
  }
  const badWrites = [
    { route: '/summary', body: {} },
    { route: '/roles', body: [] },
    { route: '/roles', body: { payload: 'x'.repeat(70 * 1024) } },
    { route: '/unknown', body: {} },
  ]
  for (const input of badWrites) {
    const res = await s.write(input)
    assert.equal(res.status, 400)
    assert.equal(res.envelope.error?.code, 'PSTACK_ARG_INVALID')
  }
})

test('guards: uiEnabled 关闭、readOnly 阻止写但读可用、令牌桶限流与异常收敛', async () => {
  const { info, calls, reg } = setup()
  const s = reg.service
  info.enabled = false
  const disabled = await s.read({ route: '/summary' })
  assert.equal(disabled.status, 404)
  assert.equal(disabled.envelope.ok, false)
  info.enabled = true
  info.readOnly = '宿主版本过低'
  const writeBlocked = await s.write({ route: '/mode', body: { sessionId: 's1', mode: 'on' } })
  assert.equal(writeBlocked.status, 403)
  assert.equal(writeBlocked.envelope.error?.code, 'PSTACK_HOST_UNSUPPORTED')
  assert.equal(calls.length, 0)
  const readOk = await s.read({ route: '/summary' })
  assert.equal(readOk.envelope.ok, true)
  info.readOnly = undefined

  // 令牌桶：容量 80，耗尽后 429（注意前面已消耗 1 个令牌，时间推进前不会再补充）
  let limited = null
  for (let i = 0; i < 120; i += 1) {
    const res = await s.read({ route: '/summary' })
    if (res.status === 429) {
      limited = res
      break
    }
  }
  assert.ok(limited, 'expected 429 after bucket exhausted')
  assert.equal(limited.envelope.error?.code, 'PSTACK_ARG_INVALID')

  const failing = setup({ fail: true })
  const err = await failing.reg.service.read({ route: '/summary' })
  assert.equal(err.status, 500)
  assert.equal(err.envelope.error?.code, 'PSTACK_INTERNAL')
})

test('installRemoteService: 无 provide 能力时返回 undefined 不抛出', () => {
  const api = {
    async handle() {
      return { status: 200, envelope: { ok: true, data: {} } }
    },
  }
  const deps = { isEnabled: () => true, readOnlyReason: () => undefined, clock: { now: () => 0 } }
  assert.equal(installRemoteService({}, api, deps), undefined)
  assert.equal(
    installRemoteService(
      {
        provide() {
          throw new Error('dup')
        },
      },
      api,
      deps,
    ),
    undefined,
  )
})
