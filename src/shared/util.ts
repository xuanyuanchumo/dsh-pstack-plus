/** 小型纯工具：JSON 规范化、修订号、防泄漏脱敏、字节截断、时间格式化。 */
import { createHash } from 'node:crypto'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** UTF-8 字节长度（不依赖 Buffer，可在浏览器 bundle 使用）。 */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length
}

/** UTF-8 字符串 ↔ base64url（无填充；不依赖 Node Buffer）。 */
export function utf8ToBase64Url(text: string): string {
  let bin = ''
  for (const b of encoder.encode(text)) bin += String.fromCharCode(b)
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function base64UrlToUtf8(encoded: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) throw new Error('invalid base64url')
  const padded = encoded.replaceAll('-', '+').replaceAll('_', '/') + '==='.slice((encoded.length + 3) % 4)
  const bin = atob(padded)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return decoder.decode(bytes)
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 键按字典序、无多余空白的 canonical JSON（数组保持顺序）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v === undefined ? null : v)).join(',') + ']'
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',') + '}'
}

export function revisionOf(doc: unknown): string {
  return sha256Hex(canonicalJson(doc)).slice(0, 16)
}

export function shortHash(input: string): string {
  return sha256Hex(input).slice(0, 8)
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

export function nowIso(now = Date.now()): string {
  return new Date(now).toISOString()
}

export function dayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10).replaceAll('-', '')
}

/** UTF-8 字节截断（不切断多字节字符）。 */
export function truncateBytes(text: string, maxBytes: number, suffix = '\n…[truncated]'): { text: string; truncated: boolean } {
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false }
  const budget = Math.max(0, maxBytes - utf8ByteLength(suffix))
  let used = 0
  let end = 0
  for (const ch of text) {
    const size = utf8ByteLength(ch)
    if (used + size > budget) break
    used += size
    end += ch.length
  }
  return { text: text.slice(0, end) + suffix, truncated: true }
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
  /[A-Za-z]:\\Users\\[^\\\s]+\\/g,
  /\/Users\/[^/\s]+\//g,
  /\/home\/[^/\s]+\//g,
]

/** 脱敏：去除常见凭据形态与用户主目录绝对路径（幂等）。 */
export function redactText(input: string): string {
  let text = String(input)
  for (const re of SECRET_PATTERNS)
    text = text.replace(re, (m) => {
      if (m.includes('Users') || m.includes('/Users/') || m.includes('/home/'))
        return m.startsWith('/') ? '/home/<user>/' : 'C:\\Users\\<user>\\'
      return m.startsWith('Bearer ') ? 'Bearer <redacted>' : '<redacted>'
    })
  return text
}

export function redactData(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactData)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/token|secret|password|apikey|api_key|authorization/i.test(k)) out[k] = '<redacted>'
      else out[k] = redactData(v)
    }
    return out
  }
  return value
}

export function compactJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compactJson) as unknown as T
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) out[k] = compactJson(v)
    return out as T
  }
  return value
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 安全文件名：白名单字符，超长或用非法字符时回退到哈希。 */
export function safeFileStem(id: string): string {
  return /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : sha256Hex(id).slice(0, 16)
}

/** 简单的最小堆/计数排序不必要；实现带界 ring buffer。 */
export class RingBuffer<T> {
  private readonly items: T[] = []
  constructor(private readonly capacity: number) {}
  push(item: T): void {
    this.items.push(item)
    if (this.items.length > this.capacity) this.items.shift()
  }
  values(): T[] {
    return [...this.items]
  }
  clear(): void {
    this.items.length = 0
  }
  get size(): number {
    return this.items.length
  }
}

/** 并发上限的简单异步 map（保持顺序）。 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = []
  results.length = items.length
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) }
      } catch (reason) {
        results[i] = { status: 'rejected', reason }
      }
    }
  }
  if (!items.length) return results
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  await Promise.all(Array.from({ length: workers }, () => worker()))
  return results
}

/** 超时包装：使用注入的 ClockPort 定时器（不直接调用 setTimeout，ADR-007）。 */
export function withTimeout<T>(p: Promise<T>, ms: number, timers: { setTimeout(fn: () => void, ms: number): () => void }): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let cancel: () => void = () => {}
    let done = false
    cancel = timers.setTimeout(() => {
      if (done) return
      done = true
      reject(new Error(`timeout after ${ms}ms`))
    }, ms)
    p.then(
      (v) => {
        if (done) return
        done = true
        cancel()
        resolve(v)
      },
      (e) => {
        if (done) return
        done = true
        cancel()
        reject(e)
      },
    )
  })
}
