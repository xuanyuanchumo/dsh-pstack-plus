/** 同源 API 客户端：统一 envelope/错误映射/超时/AbortSignal；变更请求附带 x-pstack-api: 1。 */
import type { Envelope } from './types'

const API_BASE = '/api/pstack-plus'
/** 原生 Remote 调用的独立超时：挂起视为传输失败并回退本地回环 HTTP（不占用整请求超时预算）。 */
export const REMOTE_TIMEOUT_MS = 3000

export class ApiCallError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly hint: string,
    public readonly correlationId?: string,
    public readonly status?: number,
  ) {
    super(message)
    this.name = 'ApiCallError'
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT'
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
}

/** Typert Remote 调用描述（ADR-009）；由 remote-transport.ts 注册，返回 {status, envelope} 或 undefined 触发 HTTP 回退。 */
export interface RemoteInvocation {
  method: 'GET' | 'POST' | 'PUT'
  path: string
  query?: Record<string, string>
  body?: unknown
}
export type RemoteInvoker = (invocation: RemoteInvocation) => Promise<unknown>
let remoteInvoker: RemoteInvoker | undefined

/** 供 remote-transport 注册/注销原生调用器；传 undefined 恢复纯 HTTP。 */
export function setRemoteInvoker(invoker: RemoteInvoker | undefined): void {
  remoteInvoker = invoker
}

/** 仅当当前调用器仍是该实例时注销，防止旧插件/HMR 代际清理误清掉新代际注册的调用器。 */
export function clearRemoteInvoker(invoker: RemoteInvoker): void {
  if (remoteInvoker === invoker) remoteInvoker = undefined
}

function splitApiPath(path: string): { pathname: string; query?: Record<string, string> } {
  const idx = path.indexOf('?')
  const rawPath = idx >= 0 ? path.slice(0, idx) : path
  const pathname = rawPath === '' ? '/' : rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  if (idx < 0) return { pathname }
  const query: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(path.slice(idx + 1)).entries()) query[k] = v
  return Object.keys(query).length > 0 ? { pathname, query } : { pathname }
}

function abortError(): ApiCallError {
  return new ApiCallError('PSTACK_CATALOG_UNAVAILABLE', '请求超时或已取消', '稍后重试', undefined, undefined)
}

function raceRemote(promise: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => finish(() => reject(abortError()))
    const timer = window.setTimeout(() => finish(() => resolve(undefined)), REMOTE_TIMEOUT_MS)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
  })
}

async function tryRemote<T>(
  path: string,
  opts: RequestOptions,
  method: 'GET' | 'POST' | 'PUT',
  signal: AbortSignal,
): Promise<{ handled: true; data: T } | { handled: false }> {
  const invoker = remoteInvoker
  if (!invoker) return { handled: false }
  const split = splitApiPath(path)
  const invocation: RemoteInvocation =
    method === 'GET'
      ? { method, path: split.pathname, ...(split.query ? { query: split.query } : {}) }
      : { method, path: split.pathname, body: opts.body ?? {} }
  let raw: unknown
  try {
    raw = await raceRemote(
      Promise.resolve().then(() => invoker(invocation)),
      signal,
    )
  } catch (e) {
    // 仅外部取消/整体超时向上抛出；Remote 自身抛错/挂起超时降级为 HTTP 回退。
    if (signal.aborted) throw e instanceof ApiCallError ? e : abortError()
    return { handled: false }
  }
  if (!raw || typeof raw !== 'object') return { handled: false }
  const res = raw as { status?: unknown; envelope?: Envelope<T> }
  if (typeof res.status !== 'number' || !res.envelope || typeof res.envelope !== 'object') return { handled: false }
  if (!res.envelope.ok || res.envelope.data === undefined) {
    const e = res.envelope.error
    throw new ApiCallError(
      e?.code ?? 'PSTACK_INTERNAL',
      e?.message ?? `Remote ${res.status}`,
      e?.hint ?? '查看 /pstack-doctor 或插件日志',
      e?.correlationId,
      res.status,
    )
  }
  return { handled: true, data: res.envelope.data }
}

function joinSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs)
  if (outer) {
    if (outer.aborted) ctrl.abort(outer.reason)
    else {
      const onAbort = (): void => ctrl.abort(outer.reason)
      outer.addEventListener('abort', onAbort, { once: true })
      return {
        signal: ctrl.signal,
        cleanup: () => {
          window.clearTimeout(timer)
          outer.removeEventListener('abort', onAbort)
        },
      }
    }
  }
  return { signal: ctrl.signal, cleanup: () => window.clearTimeout(timer) }
}

async function parseEnvelope<T>(res: Response): Promise<T> {
  let env: Envelope<T> | null = null
  try {
    env = (await res.json()) as Envelope<T>
  } catch {
    /* 非 JSON 响应 */
  }
  if (!env)
    throw new ApiCallError(
      'PSTACK_INTERNAL',
      `HTTP ${res.status}：响应不是合法 JSON`,
      '检查插件 Web API 是否正常挂载',
      undefined,
      res.status,
    )
  if (!env.ok || env.data === undefined) {
    const e = env.error
    throw new ApiCallError(
      e?.code ?? 'PSTACK_INTERNAL',
      e?.message ?? `HTTP ${res.status}`,
      e?.hint ?? '查看 /pstack-doctor 或插件日志',
      e?.correlationId,
      res.status,
    )
  }
  return env.data
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET'
  const { signal, cleanup } = joinSignal(opts.signal, opts.timeoutMs ?? 20_000)
  // 原生 Typert Remote 优先；不可用/撤销/传输失败时回退本地回环 HTTP。
  let remote: { handled: true; data: T } | { handled: false }
  try {
    remote = await tryRemote<T>(path, opts, method, signal)
  } catch (e) {
    cleanup()
    throw e
  }
  if (remote.handled) {
    cleanup()
    return remote.data
  }
  const headers: Record<string, string> = { accept: 'application/json' }
  const init: RequestInit = { method, headers, credentials: 'same-origin', signal }
  if (method !== 'GET') {
    headers['content-type'] = 'application/json'
    headers['x-pstack-api'] = '1'
    init.body = JSON.stringify(opts.body ?? {})
  }
  if (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin.startsWith('http')) {
    init.credentials = 'same-origin'
  }
  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, init)
  } catch {
    cleanup()
    if (signal.aborted) throw new ApiCallError('PSTACK_CATALOG_UNAVAILABLE', '请求超时或已取消', '稍后重试', undefined, undefined)
    throw new ApiCallError(
      'PSTACK_CATALOG_UNAVAILABLE',
      '无法连接本地数据接口',
      '确认插件已启用 ui.enabled 且宿主已提供 webServer',
      undefined,
      undefined,
    )
  }
  cleanup()
  return parseEnvelope<T>(res)
}

export const apiGet = <T>(path: string, signal?: AbortSignal): Promise<T> => api<T>(path, { method: 'GET', ...(signal ? { signal } : {}) })
export const apiPost = <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> =>
  api<T>(path, { method: 'POST', body, ...(signal ? { signal } : {}) })
export const apiPut = <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> =>
  api<T>(path, { method: 'PUT', body, ...(signal ? { signal } : {}) })

export function describeError(e: unknown): string {
  if (e instanceof ApiCallError) return `[${e.code}] ${e.message}${e.correlationId ? `（关联 ${e.correlationId}）` : ''}`
  return e instanceof Error ? e.message : String(e)
}
