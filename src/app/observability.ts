/**
 * 统一日志 / 指标 / 审计服务（18 §5、10 §4）。
 * - JSONL 日志 + 2MiB×3 滚动 + 7 天清理 + 内存 200 行环形缓冲（已脱敏）
 * - 计数器（按日重置 + 7 日历史，防抖持久化）
 * - 配置修改审计（1MiB×3 滚动）
 * 任何写盘失败都只降级，不向调用方抛异常（logging 永不拖垮业务）。
 */
import {
  MAX_AUDIT_BYTES,
  MAX_LOG_BYTES,
  MAX_LOG_FILES,
  MAX_METRICS_BYTES,
  MAX_RECENT_ERRORS,
  METRICS_HISTORY_DAYS,
} from '../shared/constants.js'
import { redactData, redactText, RingBuffer, dayKey } from '../shared/util.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, LogFields, Settings } from './ports.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface LogEntry {
  ts: string
  level: LogLevel
  msg: string
  fields?: Record<string, unknown>
}
export interface ErrorEntry {
  ts: string
  code: string
  correlationId: string
  message: string
  context?: string
}

export interface MetricsSnapshot {
  schemaVersion: 1
  current: { date: string; counters: Record<string, number> }
  history: { date: string; counters: Record<string, number> }[]
  totals: Record<string, number>
  history7d: Record<string, Record<string, number>>
}

export interface AuditEvent {
  action: string
  actor: 'ui' | 'tool' | 'command' | 'system' | 'migration'
  target?: string
  summary?: string
  changed?: string[]
  ok: boolean
  code?: string
  correlationId?: string
}

interface MetricsFile {
  schemaVersion: 1
  current: { date: string; counters: Record<string, number> }
  history: { date: string; counters: Record<string, number> }[]
  totals: Record<string, number>
}

export class ObservabilityService implements LoggerPort {
  private readonly logRing = new RingBuffer<LogEntry>(200)
  private readonly errorRing = new RingBuffer<ErrorEntry>(MAX_RECENT_ERRORS)
  private readonly counters = new Map<string, number>()
  private readonly totals = new Map<string, number>()
  private history: { date: string; counters: Record<string, number> }[] = []
  private currentDate: string
  private chain: Promise<void> = Promise.resolve()
  private saveTimer: (() => void) | null = null
  private dirty = false
  private loaded = false
  private cleanupDone = false
  private disposed = false

  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      settings: () => Settings
      hostVersion?: string
    },
  ) {
    this.currentDate = dayKey(deps.clock.now())
  }

  /** 读取历史 metrics（失败忽略）并执行一次日志清理。必须在注册业务前调用（可等待）。 */
  async init(): Promise<void> {
    try {
      const text = await this.deps.files.readText(this.deps.paths.metricsFile)
      if (text) {
        const parsed = JSON.parse(text) as Partial<MetricsFile>
        if (parsed && parsed.schemaVersion === 1 && parsed.current && typeof parsed.current.date === 'string') {
          this.history = Array.isArray(parsed.history) ? parsed.history.slice(-METRICS_HISTORY_DAYS) : []
          const today = dayKey(this.deps.clock.now())
          if (parsed.current.date === today) {
            for (const [k, v] of Object.entries(parsed.current.counters ?? {}))
              if (typeof v === 'number' && Number.isFinite(v)) this.counters.set(k, v)
          } else if (parsed.current.date < today) {
            this.history.push({ date: parsed.current.date, counters: { ...parsed.current.counters } })
            this.history = this.history.slice(-METRICS_HISTORY_DAYS)
          }
          for (const [k, v] of Object.entries(parsed.totals ?? {})) if (typeof v === 'number' && Number.isFinite(v)) this.totals.set(k, v)
        }
      }
    } catch {
      /* 指标文件损坏不影响运行 */
    }
    this.loaded = true
    this.rollDateIfNeeded()
    this.debug('observability.initialized', { hostVersion: this.deps.hostVersion })
    await this.enqueue(async () => {
      await this.cleanupLogsOnce()
      if (!this.dirty) {
        this.dirty = true
        await this.persistMetrics()
      }
    })
  }

  private rollDateIfNeeded(): void {
    const today = dayKey(this.deps.clock.now())
    if (today === this.currentDate) return
    this.history.push({ date: this.currentDate, counters: Object.fromEntries(this.counters) })
    this.history = this.history.slice(-METRICS_HISTORY_DAYS)
    this.counters.clear()
    this.currentDate = today
  }

  // ── LoggerPort ──
  debug(msg: string, fields?: LogFields): void {
    this.write('debug', msg, fields)
  }
  info(msg: string, fields?: LogFields): void {
    this.write('info', msg, fields)
  }
  warn(msg: string, fields?: LogFields): void {
    this.write('warn', msg, fields)
  }
  error(msg: string, fields?: LogFields): void {
    this.write('error', msg, fields)
  }

  private write(level: LogLevel, msg: string, fields?: LogFields): void {
    try {
      if (this.disposed) return
      const min = this.deps.settings().logLevel
      if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[min]) return
      const cleanMsg = redactText(msg).slice(0, 500)
      const cleanFields = fields ? (redactData(fields) as Record<string, unknown>) : undefined
      const entry: LogEntry = {
        ts: new Date(this.deps.clock.now()).toISOString(),
        level,
        msg: cleanMsg,
        ...(cleanFields ? { fields: cleanFields } : {}),
      }
      this.logRing.push(entry)
      if (level === 'error') this.increment('log.errors')
      const line = JSON.stringify(entry) + '\n'
      void this.enqueue(() =>
        this.deps.files.appendText(this.deps.paths.logFile, line, { maxBytes: MAX_LOG_BYTES, maxFiles: MAX_LOG_FILES }),
      ).catch(() => {})
    } catch {
      /* 永不抛 */
    }
  }

  // ── 指标 ──
  increment(key: string, delta = 1): void {
    try {
      if (this.disposed) return
      this.rollDateIfNeeded()
      this.counters.set(key, (this.counters.get(key) ?? 0) + delta)
      this.totals.set(key, (this.totals.get(key) ?? 0) + delta)
      this.dirty = true
      this.schedulePersist()
    } catch {
      /* ignore */
    }
  }

  private schedulePersist(): void {
    if (this.saveTimer) return
    this.saveTimer = this.deps.clock.setTimeout(() => {
      this.saveTimer = null
      void this.enqueue(async () => {
        if (this.dirty) await this.persistMetrics()
      }).catch(() => {})
    }, 1000)
  }

  private async persistMetrics(): Promise<void> {
    try {
      this.rollDateIfNeeded()
      const doc: MetricsFile = {
        schemaVersion: 1,
        current: { date: this.currentDate, counters: Object.fromEntries(this.counters) },
        history: this.history.slice(-METRICS_HISTORY_DAYS),
        totals: Object.fromEntries(this.totals),
      }
      const text = JSON.stringify(doc)
      if (Buffer.byteLength(text, 'utf8') > MAX_METRICS_BYTES) return
      this.dirty = false
      try {
        await this.deps.files.writeTextAtomic(this.deps.paths.metricsFile, text)
      } catch {
        // 写盘失败恢复 dirty，下一次 flush/递增时重试，避免指标更新永久丢失。
        this.dirty = true
      }
    } catch {
      /* ignore */
    }
  }

  /** 记录错误（脱敏后进内存环形缓冲 + 计数）；不写日志文件（调用方已 log.error 或仅统计）。 */
  recordError(code: string, correlationId: string, message: string, context?: string): ErrorEntry {
    const entry: ErrorEntry = {
      ts: new Date(this.deps.clock.now()).toISOString(),
      code,
      correlationId,
      message: redactText(message).slice(0, 300),
      ...(context ? { context: redactText(context).slice(0, 120) } : {}),
    }
    this.errorRing.push(entry)
    this.increment(`errors.${code}`)
    return entry
  }

  // ── 审计 ──
  audit(event: AuditEvent): void {
    try {
      if (this.disposed) return
      const line =
        JSON.stringify({ ts: new Date(this.deps.clock.now()).toISOString(), ...(redactData(event) as Record<string, unknown>) }) + '\n'
      void this.enqueue(() =>
        this.deps.files.appendText(this.deps.paths.auditFile, line, { maxBytes: MAX_AUDIT_BYTES, maxFiles: 3 }),
      ).catch(() => {})
    } catch {
      /* ignore */
    }
  }

  recentLogs(limit = 100): LogEntry[] {
    return this.logRing.values().slice(-Math.max(1, Math.min(200, limit)))
  }
  recentErrors(limit = MAX_RECENT_ERRORS): ErrorEntry[] {
    return this.errorRing.values().slice(-Math.max(1, Math.min(MAX_RECENT_ERRORS, limit)))
  }

  snapshot(): MetricsSnapshot {
    this.rollDateIfNeeded()
    const history7d: Record<string, Record<string, number>> = {}
    for (const h of this.history) history7d[h.date] = { ...h.counters }
    return {
      schemaVersion: 1,
      current: { date: this.currentDate, counters: Object.fromEntries(this.counters) },
      history: this.history.map((h) => ({ date: h.date, counters: { ...h.counters } })),
      totals: Object.fromEntries(this.totals),
      history7d,
    }
  }

  countersSnapshot(): Record<string, number> {
    this.rollDateIfNeeded()
    return Object.fromEntries(this.counters)
  }

  private async cleanupLogsOnce(): Promise<void> {
    if (this.cleanupDone) return
    this.cleanupDone = true
    try {
      const maxAgeMs = 7 * 24 * 60 * 60 * 1000
      const now = this.deps.clock.now()
      const logsDir = this.deps.paths.logsDir
      const entries = await this.deps.files.listDir(logsDir)
      for (const e of entries) {
        if (!e.isFile) continue
        const m = /^(plugin|errors)\.log(?:\.(\d+))?$/.exec(e.name)
        if (!m) continue
        const idx = m[2] ? Number(m[2]) : 0
        if (idx > MAX_LOG_FILES || now - e.mtimeMs > maxAgeMs) {
          await this.deps.files.remove(`${logsDir}/${e.name}`).catch(() => {})
        }
      }
      // 启动时若 plugin.log 超过 1.5× 上限，直接触发一次 rotate 由 append 负责；不主动搬动现有日志
    } catch {
      /* ignore */
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task, task)
    this.chain = run.catch(() => {})
    return run
  }

  /** 刷盘（dispose / 设置变更 / API 请求 metrics 前调用）。有 1.5s 安全超时，并始终等待已排队的日志写入收敛。 */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      this.saveTimer()
      this.saveTimer = null
    }
    const work = this.loaded
      ? this.enqueue(async () => {
          if (this.dirty) await this.persistMetrics()
        })
      : this.chain
    await new Promise<void>((resolve) => {
      let settled = false
      const cancel = this.deps.clock.setTimeout(() => {
        if (!settled) {
          settled = true
          resolve()
        }
      }, 1500)
      work.then(
        () => {
          if (!settled) {
            settled = true
            cancel()
            resolve()
          }
        },
        () => {
          if (!settled) {
            settled = true
            cancel()
            resolve()
          }
        },
      )
    })
  }

  async dispose(): Promise<void> {
    // 先关闭写入闸门，阻断卸载后新日志/审计再排队，再排空已排队的落盘任务。
    this.disposed = true
    await this.flush()
  }
}
