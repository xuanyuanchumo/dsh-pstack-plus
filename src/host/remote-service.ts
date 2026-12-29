/**
 * Typert Remote 数据通道（ADR-009）：把 PstackApi 白名单路由暴露为宿主原生 Remote 服务，
 * 供 DSH Web 客户端经 Gateway 调用；本地回环 HTTP 保留为降级通道。
 *
 * 安全边界与 HTTP 适配器对齐：uiEnabled 校验、readOnly 阻止写、令牌桶限流、请求体 64 KiB 上限、
 * 查询参数类型/尺寸校验、严格路由白名单。宿主内身份与远端访问控制由 Typert Gateway 负责。
 * 不 import 宿主内部包：原型标记字符串遵循 dsh-typert-protocol 的公开线协议（version 1）。
 */
import type { ApiResponse } from '../app/api-handler.js'
import { TokenBucket } from './api/guard.js'
import { correlationId } from '../shared/errors.js'

export const REMOTE_SERVICE_KEY = 'pstackPlus'
export const REMOTE_NAMESPACE = 'pstackPlus'
export const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods'

const REMOTE_MAX_BODY_BYTES = 64 * 1024
const REMOTE_MAX_QUERY_KEYS = 8
const REMOTE_MAX_QUERY_VALUE = 512
const SKILL_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const READ_ROUTES = new Set(['/', '/summary', '/roles', '/catalog', '/skills', '/doctor', '/metrics', '/workflow', '/settings'])
const WRITE_ROUTES: Readonly<Record<string, 'POST' | 'PUT'>> = {
  '/roles': 'PUT',
  '/roles/reset': 'POST',
  '/roles/budget': 'POST',
  '/mode': 'POST',
  '/doctor/repair': 'POST',
  '/maintenance/cleanup': 'POST',
}
const FAIL_STATUS = { PSTACK_ARG_INVALID: 400, PSTACK_HOST_UNSUPPORTED: 501, PSTACK_INTERNAL: 500 } as const

export interface RemoteApiFacade {
  handle(req: { method: string; path: string; query?: Record<string, string | undefined>; body?: unknown }): Promise<ApiResponse>
}

export interface RemoteServiceDeps {
  readonly isEnabled: () => boolean
  readonly readOnlyReason: () => string | undefined
  readonly clock: { now(): number }
  readonly log?: (level: 'debug' | 'warn', event: string, data?: Record<string, unknown>) => void
}

export interface RemoteRegistration {
  readonly serviceKey: string
  readonly namespace: string
  readonly service: PstackRemoteService
  dispose(): void
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string }

function failEnvelope(code: keyof typeof FAIL_STATUS, message: string, hint: string, status?: number): ApiResponse {
  return {
    status: status ?? FAIL_STATUS[code],
    envelope: { ok: false, error: { code, message, hint, correlationId: correlationId() } },
  }
}

/** 校验并规范化 Remote 路由路径；技能详情路径允许单段 URL 编码名称。 */
export function normalizeRemotePath(raw: unknown): Parsed<string> {
  if (typeof raw !== 'string') return { ok: false, message: 'route 必须是字符串' }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 128 || /[?#\\\s]/.test(trimmed)) return { ok: false, message: 'route 含非法字符' }
  if (!trimmed.startsWith('/')) return { ok: false, message: 'route 必须以 / 开头' }
  if (trimmed === '/') return { ok: true, value: '/' }
  const path = trimmed.replace(/\/+$/, '')
  if (READ_ROUTES.has(path) || Object.prototype.hasOwnProperty.call(WRITE_ROUTES, path)) return { ok: true, value: path }
  if (!path.startsWith('/skills/')) return { ok: false, message: 'route 不在白名单内' }
  const rest = path.slice('/skills/'.length)
  if (rest.includes('/')) return { ok: false, message: '技能路径只能包含单个名称' }
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return { ok: false, message: '技能名称编码无效' }
  }
  if (!SKILL_SEGMENT_RE.test(decoded)) return { ok: false, message: '技能名称不合法' }
  return { ok: true, value: `/skills/${decoded}` }
}

function sanitizeQuery(raw: unknown): Parsed<Record<string, string | undefined>> {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'query 必须是对象' }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > REMOTE_MAX_QUERY_KEYS) return { ok: false, message: 'query 参数过多' }
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of entries) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) return { ok: false, message: `query 参数名不合法: ${key}` }
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || value.length > REMOTE_MAX_QUERY_VALUE) return { ok: false, message: `query 参数值不合法: ${key}` }
    out[key] = value
  }
  return { ok: true, value: out }
}

function sanitizeWriteBody(raw: unknown): Parsed<Record<string, unknown>> {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'body 必须是对象' }
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(raw), 'utf8')
  } catch {
    return { ok: false, message: 'body 不可序列化' }
  }
  if (size > REMOTE_MAX_BODY_BYTES) return { ok: false, message: `body 超过 ${REMOTE_MAX_BODY_BYTES} 字节上限` }
  return { ok: true, value: raw as Record<string, unknown> }
}

/** 宿主 Gateway SRC 模式使用的服务实现；read/write 必须是普通单参数原型方法。 */
export class PstackRemoteService {
  readonly typertRemote = Object.freeze({ service: this, serviceKey: REMOTE_SERVICE_KEY, namespace: REMOTE_NAMESPACE })
  private readonly bucket: TokenBucket

  constructor(
    private readonly api: RemoteApiFacade,
    private readonly deps: RemoteServiceDeps,
  ) {
    this.bucket = new TokenBucket({ capacity: 80, refillPerSecond: 40 }, () => deps.clock.now())
  }

  async read(input: unknown): Promise<ApiResponse> {
    return this.dispatch('GET', input)
  }

  async write(input: unknown): Promise<ApiResponse> {
    return this.dispatch('WRITE', input)
  }

  private async dispatch(kind: 'GET' | 'WRITE', input: unknown): Promise<ApiResponse> {
    try {
      if (!this.deps.isEnabled()) {
        return failEnvelope('PSTACK_ARG_INVALID', '数据接口未启用（ui.enabled=false）', '在插件配置中开启 ui.enabled', 404)
      }
      if (kind === 'WRITE') {
        const reason = this.deps.readOnlyReason()
        if (reason) return failEnvelope('PSTACK_HOST_UNSUPPORTED', reason, '升级 DSH 到 ≥0.3.0-rc.5；只读面板与诊断仍可使用', 403)
      }
      const limit = this.bucket.take()
      if (!limit.ok) {
        return failEnvelope('PSTACK_ARG_INVALID', '请求过于频繁', `等待约 ${Math.ceil(limit.retryAfterMs / 1000)} 秒后重试`, 429)
      }
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return failEnvelope('PSTACK_ARG_INVALID', '输入必须是对象', '传入 { route, query } 或 { route, body }')
      }
      const req = input as { route?: unknown; query?: unknown; body?: unknown }
      const route = normalizeRemotePath(req.route)
      if (!route.ok) return failEnvelope('PSTACK_ARG_INVALID', route.message, '使用 /summary、/roles、/skills 等允许的路由')
      if (kind === 'GET') {
        if (!READ_ROUTES.has(route.value) && !route.value.startsWith('/skills/')) {
          return failEnvelope('PSTACK_ARG_INVALID', '该路由不支持读操作', '使用 write 方法提交写请求')
        }
        const query = sanitizeQuery(req.query)
        if (!query.ok) return failEnvelope('PSTACK_ARG_INVALID', query.message, 'query 仅允许短字符串参数')
        return this.normalize(await this.api.handle({ method: 'GET', path: route.value, query: query.value }))
      }
      const expected = WRITE_ROUTES[route.value]
      if (!expected) return failEnvelope('PSTACK_ARG_INVALID', '该路由不支持写操作', '使用 read 方法查询只读数据')
      const body = sanitizeWriteBody(req.body)
      if (!body.ok) return failEnvelope('PSTACK_ARG_INVALID', body.message, '缩减请求体或修正字段类型')
      return this.normalize(await this.api.handle({ method: expected, path: route.value, body: body.value }))
    } catch (e) {
      this.deps.log?.('warn', 'remote.dispatch_failed', { message: e instanceof Error ? e.message : String(e) })
      return failEnvelope('PSTACK_INTERNAL', 'Remote 调用处理失败', '稍后重试或查看宿主日志')
    }
  }

  /** 规范化为纯 JSON，防止 undefined/不可序列化值进入线协议。 */
  private normalize(res: ApiResponse): ApiResponse {
    try {
      return JSON.parse(JSON.stringify(res)) as ApiResponse
    } catch {
      return failEnvelope('PSTACK_INTERNAL', 'API 响应不可序列化', '查看宿主日志')
    }
  }
}

/** 向 Cordis 注册 pstackPlus 服务并挂载 Typert Remote 方法描述符。 */
export function installRemoteService(ctx: unknown, api: RemoteApiFacade, deps: RemoteServiceDeps): RemoteRegistration | undefined {
  const c = ctx as {
    reflect?: { provide?: (name: string, value: unknown) => () => void }
    provide?: (name: string, value: unknown) => () => void
  }
  const provide =
    typeof c?.reflect?.provide === 'function'
      ? (name: string, value: unknown) => c.reflect!.provide!(name, value)
      : typeof c?.provide === 'function'
        ? (name: string, value: unknown) => c.provide!(name, value)
        : undefined
  if (!provide) return undefined
  const service = new PstackRemoteService(api, deps)
  let disposer: (() => void) | undefined
  try {
    disposer = provide(REMOTE_SERVICE_KEY, service)
  } catch (e) {
    deps.log?.('warn', 'remote.provide_failed', { message: e instanceof Error ? e.message : String(e) })
    return undefined
  }
  Object.defineProperty(PstackRemoteService.prototype, REMOTE_METHODS_KEY, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([
        Object.freeze({ method: 'read', invocation: Object.freeze({ kind: 'direct' }) }),
        Object.freeze({ method: 'write', invocation: Object.freeze({ kind: 'direct' }) }),
      ]),
    }),
  })
  deps.log?.('debug', 'remote.service_registered', { serviceKey: REMOTE_SERVICE_KEY })
  let disposed = false
  return {
    serviceKey: REMOTE_SERVICE_KEY,
    namespace: REMOTE_NAMESPACE,
    service,
    dispose() {
      if (disposed) return
      disposed = true
      try {
        disposer?.()
      } catch {
        /* 幂等清理 */
      }
    },
  }
}
