/**
 * 本地 Web API 安全守卫（17 号文档）：
 * 回环地址 + Host 白名单（防 DNS rebinding）+ Origin/Sec-Fetch-Site 同源校验 +
 * 令牌桶限流 + 变更接口要求 application/json 与自定义头 x-pstack-api: 1 + 请求体大小上限。
 * 仅依赖 node:http 类型，不引入第三方。
 */
import type { IncomingMessage } from 'node:http'

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024
export const MUTATION_HEADER = 'x-pstack-api'

export interface RateLimitOptions {
  capacity: number
  refillPerSecond: number
}

export class TokenBucket {
  private tokens: number
  private last: number
  constructor(
    private readonly opts: RateLimitOptions,
    private readonly now: () => number,
  ) {
    this.tokens = opts.capacity
    this.last = now()
  }
  /** 取 1 个令牌；失败返回需要等待的毫秒数。 */
  take(): { ok: true } | { ok: false; retryAfterMs: number } {
    const t = this.now()
    const elapsed = Math.max(0, t - this.last)
    this.last = t
    this.tokens = Math.min(this.opts.capacity, this.tokens + (elapsed / 1000) * this.opts.refillPerSecond)
    if (this.tokens >= 1) {
      this.tokens -= 1
      return { ok: true }
    }
    const need = 1 - this.tokens
    return { ok: false, retryAfterMs: Math.max(1, Math.ceil((need / this.opts.refillPerSecond) * 1000)) }
  }
}

export function headerOf(req: IncomingMessage, name: string): string {
  const v = req.headers[name.toLowerCase()]
  if (Array.isArray(v)) return v[0] ?? ''
  return typeof v === 'string' ? v : ''
}

export function peerAddress(req: IncomingMessage): string {
  const addr = req.socket?.remoteAddress ?? ''
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr
}

/** 仅允许本机回环地址访问。 */
export function isLoopback(req: IncomingMessage): boolean {
  const a = peerAddress(req)
  return a === '127.0.0.1' || a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a)
}

function parseHostHeader(raw: string): { hostname: string; port: string; hasPort: boolean } | null {
  const value = raw.trim().toLowerCase()
  if (!value || value.length > 255 || /[\s/\\]/.test(value)) return null
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return null
    const hostname = value.slice(1, end)
    const rest = value.slice(end + 1)
    if (rest === '') return { hostname, port: '', hasPort: false }
    if (!rest.startsWith(':')) return null
    const port = rest.slice(1)
    if (!/^\d{1,5}$/.test(port)) return null
    return { hostname, port, hasPort: true }
  }
  const colon = value.lastIndexOf(':')
  if (colon === -1) return { hostname: value, port: '', hasPort: false }
  const hostname = value.slice(0, colon)
  const port = value.slice(colon + 1)
  if (!hostname || !/^\d{1,5}$/.test(port)) return null
  return { hostname, port, hasPort: true }
}

/** Host 头仅允许回环名称（防 DNS rebinding）。 */
export function isAllowedHost(req: IncomingMessage): boolean {
  const parsed = parseHostHeader(headerOf(req, 'host'))
  if (!parsed) return false
  const h = parsed.hostname
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  return !!m && m.slice(1).every((o) => Number(o) <= 255)
}

function effectivePort(url: URL): string {
  if (url.port) return url.port
  return url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80'
}

/** 同源校验：Sec-Fetch-Site 只允许 same-origin/none；Origin 必须同源或 DSH Desktop 的 dsh-app://app。 */
export function isSameOrigin(req: IncomingMessage): boolean {
  const fetchSite = headerOf(req, 'sec-fetch-site').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = headerOf(req, 'origin')
  if (!origin) return true
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol === 'dsh-app:' && parsed.host === 'app') return true
  const hostParsed = parseHostHeader(headerOf(req, 'host'))
  if (!hostParsed) return false
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  // 与宿主 Connection 的浏览器信任栅栏一致：按 Origin 的 scheme 归一化 Host 的默认端口，
  // 不比较 socket 加密位——TLS 终止代理转发到 HTTP 上游时 Host 仍应被信任。
  const originHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const originPort = effectivePort(parsed)
  const hostPort = hostParsed.hasPort ? hostParsed.port : parsed.protocol === 'https:' ? '443' : '80'
  return originHost === hostParsed.hostname && originPort === hostPort
}

/** 变更请求（POST/PUT）额外要求：content-type=application/json + x-pstack-api: 1。 */
export function checkMutationHeaders(req: IncomingMessage): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const ct = headerOf(req, 'content-type').toLowerCase()
  if (!ct.startsWith('application/json'))
    return { ok: false, status: 415, code: 'PSTACK_ARG_INVALID', message: 'Content-Type 必须是 application/json' }
  if (headerOf(req, MUTATION_HEADER).trim() !== '1')
    return { ok: false, status: 403, code: 'PSTACK_ARG_INVALID', message: '缺少同源守卫头 x-pstack-api: 1' }
  return { ok: true }
}

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cache-control': 'no-store',
}

/** 读取请求体（上限 maxBytes）；超限返回 413，不把无限流读入内存。 */
export function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; code: string; message: string }> {
  return new Promise((resolvePromise) => {
    const declared = Number(headerOf(req, 'content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      resolvePromise({ ok: false, status: 413, code: 'PSTACK_ARG_INVALID', message: `请求体超过 ${maxBytes} 字节上限` })
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let finished = false
    const finish = (r: Parameters<typeof resolvePromise>[0]): void => {
      if (!finished) {
        finished = true
        resolvePromise(r)
      }
    }
    req.on('data', (chunk: Buffer | string) => {
      if (finished) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buf.length
      if (total > maxBytes) {
        finish({ ok: false, status: 413, code: 'PSTACK_ARG_INVALID', message: `请求体超过 ${maxBytes} 字节上限` })
        // 停止继续读入但保留连接以把 413 响应写回；调用方需返回 Connection: close 并在响应后关闭。
        req.removeAllListeners('data')
        req.pause()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (finished) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        finish({ ok: true, value: {} })
        return
      }
      try {
        finish({ ok: true, value: JSON.parse(raw) as unknown })
      } catch {
        finish({ ok: false, status: 400, code: 'PSTACK_ARG_INVALID', message: '请求体不是合法 JSON' })
      }
    })
    req.on('error', () => finish({ ok: false, status: 400, code: 'PSTACK_ARG_INVALID', message: '读取请求体失败' }))
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'PSTACK_ARG_INVALID', message: '请求被中止' }))
  })
}
