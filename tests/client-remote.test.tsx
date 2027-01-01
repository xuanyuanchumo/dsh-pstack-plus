// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vite-plus/test'
import { apiGet, apiPost, ApiCallError, REMOTE_TIMEOUT_MS, setRemoteInvoker } from '../src/client/api'
import { createClient } from '../src/client/index'
import {
  createRemoteContribution,
  installRemoteTransport,
  REMOTE_NAMESPACE,
  REMOTE_SERVICE_PROPERTY,
  REMOTE_SERVICE_KEY,
} from '../src/client/remote-transport'

function httpEnvelope(data: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, data }) })
}

afterEach(() => {
  setRemoteInvoker(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Typert Remote contribution', () => {
  test('手工贡献结构：pstackPlus 命名空间、read/write direct 方法、严格 codec 与单 input 参数', () => {
    const c = createRemoteContribution() as { package: string; descriptors: Array<Record<string, unknown>> }
    expect(c.package).toBe('dsh-pstack-plus')
    expect(c.descriptors).toHaveLength(2)
    for (const d of c.descriptors) {
      expect(d.service).toBe(REMOTE_SERVICE_KEY)
      expect(d.namespace).toBe(REMOTE_NAMESPACE)
      expect(d.invocation).toEqual({ kind: 'direct' })
      expect(d.implementation).toBe(d.method)
      const params = d.parameters as Array<Record<string, unknown>>
      expect(params).toHaveLength(1)
      expect(params[0]).toMatchObject({ name: 'input', wire: 'input', source: 'json' })
      const codec = params[0].codec as Record<string, unknown>
      expect(codec.mode).toBe('strict')
      expect(typeof codec.typeSymbol).toBe('string')
      const schema = (codec.create as () => { parse: (v: unknown) => unknown })()
      expect(schema.parse({ a: 1 })).toEqual({ a: 1 })
      expect((d.result as Record<string, unknown>).mode).toBe('strict')
    }
    expect(c.descriptors.map((d) => d.method)).toEqual(['read', 'write'])
  })
})

describe('Remote transport', () => {
  test('挂载贡献并优先走 Remote read/write；查询串/请求体完整映射', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('fetch should not be called')
    })
    vi.stubGlobal('fetch', fetchMock)
    const remoteRead = vi.fn(async (input: unknown) => ({
      ok: true,
      value: { status: 200, envelope: { ok: true, data: { from: 'remote', input } } },
    }))
    const remoteWrite = vi.fn(async (input: unknown) => ({
      ok: true,
      value: { status: 200, envelope: { ok: true, data: { written: input } } },
    }))
    const unmount = vi.fn()
    const namespace = { read: remoteRead, write: remoteWrite }
    const remote = { $mount: vi.fn(async (_contribution: { descriptors: unknown[] }) => unmount) }
    const sub = { get: (k: string) => (k === 'remote' ? remote : k === REMOTE_SERVICE_PROPERTY ? namespace : undefined) }
    const ctx = {
      inject: (deps: string[], cb: (s: unknown) => void) => {
        expect(deps).toEqual(['remote'])
        cb(sub)
        return () => {}
      },
    }
    const dispose = installRemoteTransport(ctx)
    await Promise.resolve()
    await Promise.resolve()

    expect(remote.$mount).toHaveBeenCalledTimes(1)
    const contribution = remote.$mount.mock.calls[0][0]
    expect(contribution.descriptors).toHaveLength(2)
    const data = await apiGet<{ from: string; input: unknown }>('/workflow?session_id=sess-1')
    expect(data).toEqual({ from: 'remote', input: { route: '/workflow', query: { session_id: 'sess-1' } } })
    const posted = await apiPost<{ written: unknown }>('/mode', { sessionId: 'sess-1', mode: 'on' })
    expect(posted).toEqual({ written: { route: '/mode', body: { sessionId: 'sess-1', mode: 'on' } } })
    expect(fetchMock).not.toHaveBeenCalled()

    dispose()
    dispose()
    expect(unmount).toHaveBeenCalledTimes(1)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => httpEnvelope({ from: 'http' })),
    )
    expect(await apiGet('/summary')).toEqual({ from: 'http' })
  })

  test('Gateway 失败或调用抛错时自动回退 HTTP；应用 envelope 错误不回退', async () => {
    const remoteRead = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/invocation-unavailable' } })
      .mockRejectedValueOnce(new Error('carrier down'))
      .mockResolvedValueOnce({
        ok: true,
        value: {
          status: 409,
          envelope: { ok: false, error: { code: 'PSTACK_CFG_CONFLICT', message: '冲突', hint: '重新加载', correlationId: 'c1' } },
        },
      })
    const namespace = { read: remoteRead, write: remoteRead }
    const remote = { $mount: () => Promise.resolve(() => {}) }
    const ctx = { get: (k: string) => (k === 'remote' ? remote : k === REMOTE_SERVICE_PROPERTY ? namespace : undefined), inject: undefined }
    const dispose = installRemoteTransport(ctx)
    await Promise.resolve()
    await Promise.resolve()

    const fetchMock = vi.fn((url: string) => httpEnvelope({ url }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await apiGet('/summary')).toEqual({ url: '/api/pstack-plus/summary' })
    expect(await apiGet('/roles')).toEqual({ url: '/api/pstack-plus/roles' })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await expect(apiGet('/roles')).rejects.toMatchObject({
      code: 'PSTACK_CFG_CONFLICT',
      hint: '重新加载',
      correlationId: 'c1',
      status: 409,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    dispose()
  })

  test('Remote 超时/外部取消可正常收敛；无 remote 服务时保持纯 HTTP', async () => {
    const fetchMock = vi.fn(() => httpEnvelope({ ok: 1 }))
    vi.stubGlobal('fetch', fetchMock)
    const dispose = installRemoteTransport({})
    expect(await apiGet('/summary')).toEqual({ ok: 1 })
    dispose()

    const pending = { $mount: () => Promise.resolve(() => {}) }
    const hanging = new Promise(() => {})
    const namespace = { read: () => hanging, write: () => hanging }
    const dispose2 = installRemoteTransport({
      get: (k: string) => (k === 'remote' ? pending : k === REMOTE_SERVICE_PROPERTY ? namespace : undefined),
    })
    await Promise.resolve()
    await Promise.resolve()
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(apiGet('/summary', ctrl.signal)).rejects.toBeInstanceOf(ApiCallError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    dispose2()
  })

  test('旧代际清理不误清新 Remote invoker；无 slots 时客户端 apply 清理仍释放 Remote', async () => {
    const makeCtx = (tag: string, unmount = vi.fn()) => {
      const namespace = {
        read: vi.fn(async () => ({ ok: true, value: { status: 200, envelope: { ok: true, data: { from: tag } } } })),
        write: vi.fn(async () => ({ ok: true, value: { status: 200, envelope: { ok: true, data: { from: tag } } } })),
      }
      return {
        ctx: {
          remote: { $mount: vi.fn(async () => unmount) },
          'remote.pstackPlus': namespace,
        },
        namespace,
        unmount,
      }
    }

    // 1) 两次安装重叠：释放旧安装不得清掉新安装的 invoker
    const fetchMock = vi.fn(() => httpEnvelope({ from: 'http' }))
    vi.stubGlobal('fetch', fetchMock)
    const a = makeCtx('r1')
    const b = makeCtx('r2')
    const disposeA = installRemoteTransport(a.ctx)
    await Promise.resolve()
    await Promise.resolve()
    const disposeB = installRemoteTransport(b.ctx)
    await Promise.resolve()
    await Promise.resolve()
    disposeA()
    expect(await apiGet('/summary')).toEqual({ from: 'r2' })
    expect(fetchMock).not.toHaveBeenCalled()
    disposeB()
    expect(await apiGet('/summary')).toEqual({ from: 'http' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 2) 宿主未提供 slots 时 createClient().apply 的清理必须释放已挂载 Remote
    fetchMock.mockClear()
    const c = makeCtx('no-slots')
    const app = createClient()
    const disposeApp = app.apply(c.ctx)
    await Promise.resolve()
    await Promise.resolve()
    expect(await apiGet('/summary')).toEqual({ from: 'no-slots' })
    disposeApp()
    expect(await apiGet('/summary')).toEqual({ from: 'http' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('Remote 挂起超过独立预算后自动回退 HTTP，不拖到整请求超时', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(() => httpEnvelope({ from: 'http-fallback' }))
      vi.stubGlobal('fetch', fetchMock)
      const hanging = new Promise(() => {})
      const namespace = { read: () => hanging, write: () => hanging }
      const dispose = installRemoteTransport({
        get: (k: string) =>
          k === 'remote' ? { $mount: () => Promise.resolve(() => {}) } : k === REMOTE_SERVICE_PROPERTY ? namespace : undefined,
      })
      await Promise.resolve()
      await Promise.resolve()
      const pending = apiGet<{ from: string }>('/summary')
      await vi.advanceTimersByTimeAsync(REMOTE_TIMEOUT_MS + 1)
      await expect(pending).resolves.toEqual({ from: 'http-fallback' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
