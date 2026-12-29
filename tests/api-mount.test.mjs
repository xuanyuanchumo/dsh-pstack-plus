import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createApiHandler, mountWebApi } from '../dist/host/api/mount.js'
import { TokenBucket, checkMutationHeaders, isAllowedHost, isLoopback, isSameOrigin } from '../dist/host/api/guard.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
test('guard units: token bucket refill, loopback/host/origin/mutation header parsing', () => {
  let now = 0
  const b = new TokenBucket({ capacity: 2, refillPerSecond: 10 }, () => now)
  assert.equal(b.take().ok, true)
  assert.equal(b.take().ok, true)
  const denied = b.take()
  assert.equal(denied.ok, false)
  assert.equal(denied.retryAfterMs, 100)
  now = 100
  assert.equal(b.take().ok, true)

  const req = (headers, addr = '127.0.0.1') => ({ headers, socket: { remoteAddress: addr }, method: 'POST' })
  assert.equal(isLoopback(req({}, '::ffff:127.0.0.1')), true)
  assert.equal(isLoopback(req({}, '::1')), true)
  assert.equal(isLoopback(req({}, '10.0.0.1')), false)
  assert.equal(isLoopback(req({}, '127.0.0.1.evil.com')), false)

  assert.equal(isAllowedHost(req({ host: 'localhost:3000' })), true)
  assert.equal(isAllowedHost(req({ host: '127.0.0.1:3000' })), true)
  assert.equal(isAllowedHost(req({ host: '[::1]:3000' })), true)
  assert.equal(isAllowedHost(req({ host: 'evil.com' })), false)
  assert.equal(isAllowedHost(req({ host: 'localhost.evil.com:3000' })), false)
  assert.equal(isAllowedHost(req({ host: '127.999.0.1' })), false)
  assert.equal(isAllowedHost(req({ host: 'localhost:abc' })), false)
  assert.equal(isAllowedHost(req({})), false)

  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000' })), true)
  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' })), true)
  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:4000' })), false)
  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000', origin: 'http://evil.com:3000' })), false)
  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000', origin: 'null' })), false)
  assert.equal(isSameOrigin(req({ host: '127.0.0.1:3000', origin: 'dsh-app://app' })), true)
  assert.equal(isSameOrigin(req({ host: 'localhost:3000', origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(isSameOrigin(req({ host: 'localhost:3000', origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' })), false)
  // 与宿主 Connection 信任栅栏一致：比较 authority（含 Origin scheme 默认端口归一化），支持 TLS 代理转发。
  assert.equal(isSameOrigin(req({ host: 'localhost:3000', origin: 'https://localhost:3000' })), true)
  assert.equal(isSameOrigin(req({ host: 'localhost', origin: 'https://localhost' })), true)
  assert.equal(isSameOrigin(req({ host: 'localhost:443', origin: 'https://localhost' })), true)
  assert.equal(isSameOrigin(req({ host: 'localhost:80', origin: 'https://localhost' })), false)
  assert.equal(isSameOrigin(req({ host: 'localhost', origin: 'https://localhost:8443' })), false)

  assert.equal(checkMutationHeaders(req({ 'content-type': 'application/json; charset=utf-8', 'x-pstack-api': '1' })).ok, true)
  const ct = checkMutationHeaders(req({ 'content-type': 'text/plain', 'x-pstack-api': '1' }))
  assert.equal(ct.ok, false)
  assert.equal(ct.status, 415)
  const hdr = checkMutationHeaders(req({ 'content-type': 'application/json' }))
  assert.equal(hdr.ok, false)
  assert.equal(hdr.status, 403)
})
function request(port, method, path, headers = {}, body) {
  return new Promise((resolvePromise, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try {
          json = JSON.parse(text)
        } catch {}
        resolvePromise({ status: res.statusCode, headers: res.headers, json, text })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('mount HTTP security chain over loopback', async () => {
  const clock = new FakeClock()
  let uiEnabled = true
  let captured = null
  const api = {
    handle: async (req) => {
      captured = req
      if (req.path === '/boom') throw new Error('unexpected crash')
      return { status: 200, envelope: { ok: true, data: { path: req.path, query: req.query, method: req.method } } }
    },
  }
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const handler = createApiHandler({
    api,
    clock,
    logger,
    settings: () => ({ uiEnabled }),
    rateLimit: { capacity: 50, refillPerSecond: 0 },
  })
  const server = http.createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  try {
    const okRes = await request(port, 'GET', '/api/pstack-plus/summary?x=1', { host: `127.0.0.1:${port}`, origin: base })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.json.ok, true)
    assert.equal(okRes.json.data.query.x, '1')
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff')
    assert.equal(okRes.headers['x-frame-options'], 'DENY')
    assert.equal(okRes.headers['cache-control'], 'no-store')
    assert.match(okRes.headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.equal(okRes.headers['content-type'], 'application/json; charset=utf-8')

    assert.equal((await request(port, 'GET', '/api/pstack-plus/summary', { host: 'evil.com' })).status, 403)
    assert.equal(
      (await request(port, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${port}`, origin: 'http://evil.com' })).status,
      403,
    )
    assert.equal(
      (await request(port, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' })).status,
      403,
    )
    const dshOrigin = await request(port, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${port}`, origin: 'dsh-app://app' })
    assert.equal(dshOrigin.status, 200)
    // 无 Origin 的本机 curl 也允许
    assert.equal((await request(port, 'GET', '/api/pstack-plus/summary', { host: `localhost:${port}` })).status, 200)

    clock.advance(10_000) // 重置令牌桶
    const del = await request(port, 'DELETE', '/api/pstack-plus/summary', { host: `127.0.0.1:${port}` })
    assert.equal(del.status, 405)
    assert.equal(del.headers.allow, 'GET, POST, PUT')

    const noCt = await request(port, 'POST', '/api/pstack-plus/mode', { host: `127.0.0.1:${port}` }, '{}')
    assert.equal(noCt.status, 415)
    const noHdr = await request(
      port,
      'POST',
      '/api/pstack-plus/mode',
      { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      '{}',
    )
    assert.equal(noHdr.status, 403)
    const okPost = await request(
      port,
      'POST',
      '/api/pstack-plus/mode',
      {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json; charset=utf-8',
        'x-pstack-api': '1',
      },
      JSON.stringify({ sessionId: 's1', mode: 'on' }),
    )
    assert.equal(okPost.status, 200)
    assert.deepEqual(captured.body, { sessionId: 's1', mode: 'on' })

    const badJson = await request(
      port,
      'PUT',
      '/api/pstack-plus/roles',
      {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'x-pstack-api': '1',
      },
      '{bad',
    )
    assert.equal(badJson.status, 400)

    // 声明超限 Content-Length → 413 且 Connection: close
    const tooLarge = await request(port, 'PUT', '/api/pstack-plus/roles', {
      host: `127.0.0.1:${port}`,
      'content-type': 'application/json',
      'x-pstack-api': '1',
      'content-length': String(70 * 1024),
    })
    assert.equal(tooLarge.status, 413)
    assert.equal(tooLarge.headers.connection, 'close')

    const outside = await request(port, 'GET', '/other/path', { host: `127.0.0.1:${port}` })
    assert.equal(outside.status, 404)
    assert.equal((await request(port, 'GET', '/api/pstack-plus/boom', { host: `127.0.0.1:${port}` })).status, 500)

    // 限流：独立实例 capacity=2 refill=0，第三次 429 且带 retry-after
    const rlClock = new FakeClock()
    let rlApiCalls = 0
    const rlHandler = createApiHandler({
      api: {
        handle: async () => {
          rlApiCalls += 1
          return { status: 200, envelope: { ok: true, data: {} } }
        },
      },
      clock: rlClock,
      logger,
      settings: () => ({ uiEnabled: true }),
      rateLimit: { capacity: 2, refillPerSecond: 1 },
    })
    const rlServer = http.createServer((req, res) => {
      void rlHandler(req, res)
    })
    await new Promise((r) => rlServer.listen(0, '127.0.0.1', r))
    const rlPort = rlServer.address().port
    try {
      const statuses = []
      for (let i = 0; i < 3; i++) statuses.push(await request(rlPort, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${rlPort}` }))
      assert.deepEqual(
        statuses.map((r) => r.status),
        [200, 200, 429],
      )
      assert.ok(Number(statuses[2].headers['retry-after']) >= 1)
      assert.equal(rlApiCalls, 2)
      rlClock.advance(60_000)
      assert.equal((await request(rlPort, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${rlPort}` })).status, 200)
    } finally {
      await new Promise((r) => rlServer.close(r))
    }

    uiEnabled = false
    const disabled = await request(port, 'GET', '/api/pstack-plus/summary', { host: `127.0.0.1:${port}` })
    assert.equal(disabled.status, 404)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('mount: 前缀边界拒绝 /api/pstack-plusX；只读降级拒绝变更但放行 GET；webServer 注册形状/清理', async () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  let apiCalls = 0
  const api = {
    handle: async (req) => {
      apiCalls++
      return { status: 200, envelope: { ok: true, data: { path: req.path, method: req.method } } }
    },
  }
  const handler = createApiHandler({
    api,
    clock: new FakeClock(),
    logger,
    settings: () => ({ uiEnabled: true }),
    rateLimit: { capacity: 50, refillPerSecond: 50 },
    readOnlyReason: () => '宿主低于最低要求，插件只读降级',
  })
  const server = http.createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try {
    const host = { host: `127.0.0.1:${port}` }
    const get = await request(port, 'GET', '/api/pstack-plus/summary', host)
    assert.equal(get.status, 200)
    assert.equal(apiCalls, 1)
    const mut = await request(
      port,
      'POST',
      '/api/pstack-plus/mode',
      { ...host, 'content-type': 'application/json', 'x-pstack-api': '1' },
      '{}',
    )
    assert.equal(mut.status, 403)
    assert.equal(mut.json.error.code, 'PSTACK_HOST_UNSUPPORTED')
    assert.ok(mut.json.error.message.includes('只读降级'))
    assert.equal(apiCalls, 1, '只读拒绝不应进入业务 API')
    const pref = await request(port, 'GET', '/api/pstack-plusX/summary', host)
    assert.equal(pref.status, 404)
    assert.equal(apiCalls, 1)
  } finally {
    await new Promise((r) => server.close(r))
  }

  let registered = null
  let unregistered = 0
  let mounted = null
  const web = {
    register(route) {
      registered = route
      return () => {
        unregistered++
      }
    },
  }
  const ctx = {
    get: (n) => (n === 'webServer' ? web : undefined),
    effect: (fn) => {
      const d = fn()
      return {
        dispose() {
          if (typeof d === 'function') d()
        },
      }
    },
  }
  const stop = mountWebApi(ctx, {
    api,
    clock: new FakeClock(),
    logger,
    settings: () => ({ uiEnabled: true }),
    onMounted: (m) => {
      mounted = m
    },
  })
  assert.equal(mounted, true)
  assert.equal(registered.kind, 'prefix')
  assert.equal(registered.path, '/api/pstack-plus')
  assert.equal(registered.auth, 'anonymous')
  assert.equal(typeof registered.handler, 'function')
  stop()
  assert.equal(unregistered, 1)

  const missing = mountWebApi(
    { get: () => undefined },
    {
      api,
      clock: new FakeClock(),
      logger,
      settings: () => ({ uiEnabled: true }),
      onMounted: (m) => {
        mounted = m
      },
    },
  )
  assert.equal(mounted, false)
  missing()
})
