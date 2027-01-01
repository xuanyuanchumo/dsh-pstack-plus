/**
 * Typert Remote 客户端传输（ADR-009）：把手工严格 codec 的 Remote 贡献挂载到宿主 Gateway，
 * 为 api.ts 注册原生调用器；Gateway 不可用、方法撤销或传输失败时 api.ts 自动回退本地 HTTP。
 * 不依赖宿主内部生成包，线协议字段与 dsh-typert-protocol / dsh-api-gateway 公开契约一致。
 */
import { clearRemoteInvoker, setRemoteInvoker, type RemoteInvocation, type RemoteInvoker } from './api'

export const REMOTE_SERVICE_KEY = 'pstackPlus'
export const REMOTE_NAMESPACE = 'pstackPlus'
export const REMOTE_SERVICE_PROPERTY = `remote.${REMOTE_NAMESPACE}`

interface RemoteNamespace {
  read?: (input: unknown) => Promise<unknown>
  write?: (input: unknown) => Promise<unknown>
}

interface RemoteServiceLike {
  $mount?: (contribution: unknown) => unknown
  pstackPlus?: RemoteNamespace
}

function jsonCodec(): Record<string, unknown> {
  return {
    mode: 'strict',
    typeSymbol: 'PstackPlusRemoteJson',
    create: () => ({ parse: (value: unknown) => value }),
  }
}

function descriptor(method: 'read' | 'write'): Record<string, unknown> {
  return {
    id: `dsh-pstack-plus/remote/${method}`,
    service: REMOTE_SERVICE_KEY,
    namespace: REMOTE_NAMESPACE,
    method,
    implementation: method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'input', wire: 'input', source: 'json', codec: jsonCodec() }],
    result: jsonCodec(),
  }
}

/** 手工构造的 Remote 贡献：两组 direct 方法，每个单参数 input，严格 codec 身份解析。 */
export function createRemoteContribution(): Record<string, unknown> {
  return { package: 'dsh-pstack-plus', descriptors: [descriptor('read'), descriptor('write')] }
}

function safeGet(ctx: unknown, key: string): unknown {
  try {
    const c = ctx as { get?: (name: string) => unknown } | undefined
    if (c && typeof c.get === 'function') return c.get(key)
  } catch {
    /* Cordis 未注入服务读取会抛错 */
  }
  try {
    const value = (ctx as Record<string, unknown> | undefined)?.[key]
    return value
  } catch {
    return undefined
  }
}

function disposeMaybe(value: unknown): void {
  if (typeof value !== 'function') return
  try {
    const result = (value as () => unknown)()
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      void (result as Promise<unknown>).catch(() => undefined)
    }
  } catch {
    /* 清理失败不影响后续回退 */
  }
}

function mountRemote(source: unknown, remote: RemoteServiceLike): () => void {
  let disposed = false
  let teardown: unknown
  let active = false
  let registered: RemoteInvoker | undefined
  const contribution = createRemoteContribution()
  let mounted: unknown
  try {
    mounted = remote.$mount!(contribution)
  } catch {
    return () => {
      disposed = true
    }
  }
  Promise.resolve(mounted)
    .then((off) => {
      if (disposed) {
        disposeMaybe(off)
        return
      }
      teardown = off
      const ns = (safeGet(source, REMOTE_SERVICE_PROPERTY) ?? safeGet(source, REMOTE_NAMESPACE) ?? remote.pstackPlus) as
        | RemoteNamespace
        | undefined
      if (!ns || typeof ns.read !== 'function') return
      active = true
      const invoker: RemoteInvoker = async (inv: RemoteInvocation) => {
        if (disposed || !active || !ns) return undefined
        try {
          const input =
            inv.method === 'GET'
              ? { route: inv.path, ...(inv.query ? { query: inv.query } : {}) }
              : { route: inv.path, body: inv.body ?? {} }
          const result = inv.method === 'GET' ? await ns.read!(input) : await ns.write!(input)
          if (!result || typeof result !== 'object') return undefined
          const r = result as { ok?: unknown; value?: unknown }
          if (r.ok !== true) return undefined
          return r.value
        } catch {
          return undefined
        }
      }
      registered = invoker
      setRemoteInvoker(invoker)
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    active = false
    if (registered) {
      clearRemoteInvoker(registered)
      registered = undefined
    }
    disposeMaybe(teardown)
    teardown = undefined
  }
}

/**
 * 安装 Remote 传输：优先经 ctx.inject(['remote']) 等宿主 Gateway 客户端就绪；
 * 不支持 inject 时直接读取 ctx.remote。返回值用于插件卸载清理。
 */
export function installRemoteTransport(ctx: unknown): () => void {
  let disposed = false
  let cleanupActive: (() => void) | undefined
  let injectedDisposer: (() => void) | undefined
  const activate = (source: unknown): void => {
    if (disposed) return
    cleanupActive?.()
    cleanupActive = undefined
    const remote = (safeGet(source, 'remote') ?? safeGet(ctx, 'remote')) as RemoteServiceLike | undefined
    if (!remote || typeof remote.$mount !== 'function') return
    cleanupActive = mountRemote(source, remote)
  }
  const c = ctx as { inject?: (deps: string[], cb: (sub: unknown) => void) => unknown }
  if (typeof c?.inject === 'function') {
    try {
      const ret = c.inject(['remote'], (sub) => {
        activate(sub)
      })
      if (typeof ret === 'function') injectedDisposer = ret as () => void
    } catch {
      activate(ctx)
    }
  } else {
    activate(ctx)
  }
  return () => {
    if (disposed) return
    disposed = true
    try {
      injectedDisposer?.()
    } catch {
      /* ignore */
    }
    cleanupActive?.()
    cleanupActive = undefined
  }
}
