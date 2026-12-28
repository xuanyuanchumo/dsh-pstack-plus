/** 同源 API 客户端：统一 envelope/错误映射/超时/AbortSignal；变更请求附带 x-pstack-api: 1。 */
import type { Envelope } from './types'

const API_BASE = '/api/pstack-plus'

export class ApiCallError extends Error {
  constructor(public readonly code: string, message: string, public readonly hint: string, public readonly correlationId?: string, public readonly status?: number) {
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

function joinSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController()
  const timer = window.setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs)
  if (outer) {
    if (outer.aborted) ctrl.abort(outer.reason)
    else {
      const onAbort = (): void => ctrl.abort(outer.reason)
      outer.addEventListener('abort', onAbort, { once: true })
      return { signal: ctrl.signal, cleanup: () => { window.clearTimeout(timer); outer.removeEventListener('abort', onAbort) } }
    }
  }
  return { signal: ctrl.signal, cleanup: () => window.clearTimeout(timer) }
}

async function parseEnvelope<T>(res: Response): Promise<T> {
  let env: Envelope<T> | null = null
  try { env = await res.json() as Envelope<T> } catch { /* 非 JSON 响应 */ }
  if (!env) throw new ApiCallError('PSTACK_INTERNAL', `HTTP ${res.status}：响应不是合法 JSON`, '检查插件 Web API 是否正常挂载', undefined, res.status)
  if (!env.ok || env.data === undefined) {
    const e = env.error
    throw new ApiCallError(e?.code ?? 'PSTACK_INTERNAL', e?.message ?? `HTTP ${res.status}`, e?.hint ?? '查看 /pstack-doctor 或插件日志', e?.correlationId, res.status)
  }
  return env.data
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET'
  const { signal, cleanup } = joinSignal(opts.signal, opts.timeoutMs ?? 20_000)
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
  } catch (e) {
    cleanup()
    if (signal.aborted) throw new ApiCallError('PSTACK_CATALOG_UNAVAILABLE', '请求超时或已取消', '稍后重试', undefined, undefined)
    throw new ApiCallError('PSTACK_CATALOG_UNAVAILABLE', '无法连接本地数据接口', '确认插件已启用 ui.enabled 且宿主已提供 webServer', undefined, undefined)
  }
  cleanup()
  return parseEnvelope<T>(res)
}

export const apiGet = <T>(path: string, signal?: AbortSignal): Promise<T> => api<T>(path, { method: 'GET', ...(signal ? { signal } : {}) })
export const apiPost = <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> => api<T>(path, { method: 'POST', body, ...(signal ? { signal } : {}) })
export const apiPut = <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> => api<T>(path, { method: 'PUT', body, ...(signal ? { signal } : {}) })

export function describeError(e: unknown): string {
  if (e instanceof ApiCallError) return `[${e.code}] ${e.message}${e.correlationId ? `（关联 ${e.correlationId}）` : ''}`
  return e instanceof Error ? e.message : String(e)
}