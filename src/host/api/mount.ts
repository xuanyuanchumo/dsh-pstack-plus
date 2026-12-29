/**
 * Web API 挂载适配：把 Node IncomingMessage/ServerResponse 桥接到 PstackApi，
 * 先过 guard（回环/Host/同源/限流/内容类型/变更头/体积），再统一输出 JSON envelope 与安全响应头。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { API_BASE } from '../../shared/constants.js'
import { correlationId } from '../../shared/errors.js'
import type { ApiResponse, PstackApi } from '../../app/api-handler.js'
import type { ClockPort, LoggerPort, Settings } from '../../app/ports.js'
import type { HostWebServerService } from '../adapters/types.js'
import {
  SECURITY_HEADERS,
  TokenBucket,
  checkMutationHeaders,
  headerOf,
  isAllowedHost,
  isLoopback,
  isSameOrigin,
  readJsonBody,
  type RateLimitOptions,
} from './guard.js'
import { getService } from '../exec-utils.js'
import { toDisposer } from '../effect.js'

export interface MountWebDeps {
  api: PstackApi
  clock: ClockPort
  logger: LoggerPort
  settings: () => Settings
  onMounted?: (mounted: boolean) => void
  rateLimit?: RateLimitOptions
  maxBodyBytes?: number
  /** 只读降级原因（宿主低于 HOST_FLOOR）；返回非空时拒绝一切变更请求。 */
  readOnlyReason?: () => string | undefined
}

const DEFAULT_RATE: RateLimitOptions = { capacity: 40, refillPerSecond: 20 }

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      /* ignore */
    }
    return
  }
  const body = JSON.stringify(payload)
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    ...SECURITY_HEADERS,
    ...extraHeaders,
  }
  try {
    res.writeHead(status, headers)
    res.end(body)
  } catch {
    try {
      res.end()
    } catch {
      /* ignore */
    }
  }
}

function failBody(
  status: number,
  code: string,
  message: string,
  hint: string,
  corr: string,
  headers: Record<string, string> = {},
): { status: number; payload: unknown; headers: Record<string, string> } {
  return {
    status,
    headers,
    payload: { ok: false, error: { code, message, hint, correlationId: corr } },
  }
}

export function createApiHandler(deps: MountWebDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const bucket = new TokenBucket(deps.rateLimit ?? DEFAULT_RATE, () => deps.clock.now())
  const maxBodyBytes = deps.maxBodyBytes ?? 64 * 1024

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const corr = correlationId()
    try {
      if (!deps.settings().uiEnabled) {
        const f = failBody(404, 'PSTACK_ARG_INVALID', '数据接口未启用（ui.enabled=false）', '在插件配置中开启 ui.enabled', corr)
        sendJson(res, f.status, f.payload)
        return
      }
      if (!isLoopback(req)) {
        const f = failBody(403, 'PSTACK_ARG_INVALID', '仅允许本机回环访问', '从本机 DSH 客户端访问', corr)
        sendJson(res, f.status, f.payload)
        return
      }
      if (!isAllowedHost(req)) {
        const f = failBody(
          403,
          'PSTACK_ARG_INVALID',
          'Host 头不被允许（仅回环名称）',
          '使用 http://127.0.0.1:<port> 或 localhost 访问',
          corr,
        )
        sendJson(res, f.status, f.payload)
        return
      }
      if (!isSameOrigin(req)) {
        const f = failBody(403, 'PSTACK_ARG_INVALID', '跨源请求被拒绝', '仅允许同源或 DSH Desktop 客户端访问', corr)
        sendJson(res, f.status, f.payload)
        return
      }
      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'POST' && method !== 'PUT') {
        const f = failBody(405, 'PSTACK_ARG_INVALID', `不支持的 HTTP 方法 ${method}`, '仅支持 GET/POST/PUT', corr, {
          allow: 'GET, POST, PUT',
        })
        sendJson(res, f.status, f.payload, f.headers)
        return
      }
      const ro = deps.readOnlyReason?.()
      if (ro && method !== 'GET') {
        const f = failBody(403, 'PSTACK_HOST_UNSUPPORTED', ro, '升级 DSH 到 ≥0.3.0-rc.5；只读面板与诊断仍可使用', corr)
        sendJson(res, f.status, f.payload)
        return
      }
      const limit = bucket.take()
      if (!limit.ok) {
        const f = failBody(429, 'PSTACK_ARG_INVALID', '请求过于频繁', '稍后重试', corr, {
          'retry-after': String(Math.ceil(limit.retryAfterMs / 1000)),
        })
        sendJson(res, f.status, f.payload, f.headers)
        return
      }
      let body: unknown
      if (method !== 'GET') {
        const h = checkMutationHeaders(req)
        if (!h.ok) {
          const f = failBody(h.status, h.code, h.message, '为变更接口附加 Content-Type: application/json 与 x-pstack-api: 1 头', corr)
          sendJson(res, f.status, f.payload)
          return
        }
        const parsed = await readJsonBody(req, maxBodyBytes)
        if (!parsed.ok) {
          const f = failBody(
            parsed.status,
            parsed.code,
            parsed.message,
            '缩小请求体或修正 JSON',
            corr,
            parsed.status === 413 ? { connection: 'close' } : {},
          )
          sendJson(res, f.status, f.payload, f.headers)
          return
        }
        body = parsed.value
      }
      const url = new URL(req.url ?? '/', `http://${headerOf(req, 'host') || '127.0.0.1'}`)
      let pathname = url.pathname
      if (pathname !== API_BASE && !pathname.startsWith(API_BASE + '/')) {
        const f = failBody(404, 'PSTACK_ARG_INVALID', '未知接口路径', `基址为 ${API_BASE}`, corr)
        sendJson(res, f.status, f.payload)
        return
      }
      pathname = pathname.slice(API_BASE.length) || '/'
      const query: Record<string, string | undefined> = {}
      for (const [k, v] of url.searchParams.entries()) query[k] = v
      const apiRes: ApiResponse = await deps.api.handle({
        method,
        path: pathname,
        query,
        ...(method !== 'GET' ? { body } : {}),
      })
      sendJson(res, apiRes.status, apiRes.envelope, apiRes.headers ?? {})
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      deps.logger.error('web.api_unhandled', { correlationId: corr, error: detail })
      const f = failBody(500, 'PSTACK_INTERNAL', '内部错误', '复制关联 ID 查看插件日志', corr)
      sendJson(res, f.status, f.payload)
    }
  }
}

/** 通过可选 webServer 注册前缀路由；返回注销函数。 */
export function mountWebApi(ctx: unknown, deps: MountWebDeps): () => void {
  const web = getService<HostWebServerService>(ctx, 'webServer')
  if (!web || typeof web.register !== 'function') {
    deps.onMounted?.(false)
    return () => {}
  }
  const handler = createApiHandler(deps)
  let off: unknown
  try {
    const c = ctx as { effect?: (f: () => unknown, l?: string) => unknown }
    const register = (): unknown => web.register({ kind: 'prefix', path: API_BASE, auth: 'anonymous', handler })
    off = c && typeof c.effect === 'function' ? c.effect(register, 'pstack: web api') : register()
    deps.onMounted?.(true)
    deps.logger.info('web.api_mounted', { base: API_BASE })
  } catch (e) {
    deps.onMounted?.(false)
    deps.logger.warn('web.mount_failed', { error: e instanceof Error ? e.message : String(e) })
    return () => {}
  }
  return toDisposer(off)
}
