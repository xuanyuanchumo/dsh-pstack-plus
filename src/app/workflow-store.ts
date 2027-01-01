/**
 * 会话工作流状态存储层：内存缓存 + 串行队列 + 原子文件侧车 + 损坏隔离。
 * 同步检查点入口在内存推进后调用 schedulePersist 合并落盘；persist 执行时总是写调用方传入的最新快照且不回退更新缓存。
 */
import { MAX_STATE_BYTES, SESSION_ID_RE } from '../shared/constants.js'
import { correlationId, fail, ok, type Result } from '../shared/errors.js'
import { safeFileStem } from '../shared/util.js'
import { createWorkflowState, parseWorkflowState, type WorkflowState } from '../domain/workflow/checkpoint.js'
import { sessionFilePath, type AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, SessionDomainHandle } from './ports.js'
import type { ObservabilityService } from './observability.js'

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  try {
    return JSON.stringify(e) ?? 'unknown error'
  } catch {
    return 'unknown error'
  }
}

export interface WorkflowStorageStatus {
  backend: 'storageDomain' | 'file-fallback'
  domainAttached: boolean
  domainHealthy: boolean
  fileMirror: boolean
  domainErrors: number
  lastDomainError?: string
}

export interface WorkflowStoreDeps {
  files: FilePort
  clock: ClockPort
  paths: AppPaths
  observability: ObservabilityService
  logger: LoggerPort
  defaultMode: () => 'on' | 'off'
}

export class WorkflowStore {
  private readonly states = new Map<string, WorkflowState>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly persistScheduled = new Set<string>()
  private domain: SessionDomainHandle | null = null
  private domainHealthy = true
  private domainErrors = 0
  private lastDomainError: string | undefined

  constructor(private readonly deps: WorkflowStoreDeps) {}

  storageStatus(): WorkflowStorageStatus {
    const attached = this.domain !== null
    return {
      backend: attached && this.domainHealthy ? 'storageDomain' : 'file-fallback',
      domainAttached: attached,
      domainHealthy: attached && this.domainHealthy,
      fileMirror: true,
      domainErrors: this.domainErrors,
      ...(this.lastDomainError ? { lastDomainError: this.lastDomainError } : {}),
    }
  }

  private noteDomainError(e: unknown): void {
    this.domainHealthy = false
    this.domainErrors += 1
    this.lastDomainError = e instanceof Error ? e.message : String(e)
    this.deps.logger.warn('workflow.domain_unavailable', { error: this.lastDomainError })
  }

  /** 绑定宿主 storageDomain 句柄；已缓存的文件态按 updatedAt 合并迁移到域存储。 */
  attachDomain(handle: SessionDomainHandle): void {
    if (this.domain === handle) return
    const previous = this.domain
    this.domain = handle
    this.domainHealthy = true
    this.lastDomainError = undefined
    if (previous) {
      try {
        void previous.close().catch(() => undefined)
      } catch {
        /* ignore */
      }
    }
    for (const st of Array.from(this.states.values())) {
      void this.withSession(st.sessionId, async () => {
        if (this.domain !== handle) return
        let existing: WorkflowState | undefined
        try {
          existing = handle.table.get(st.sessionId)
        } catch (e) {
          this.noteDomainError(e)
          return
        }
        const cur = this.states.get(st.sessionId)
        if (!cur) return
        if (existing && existing.sessionId === st.sessionId && existing.updatedAt >= cur.updatedAt) {
          this.states.set(st.sessionId, existing)
          return
        }
        try {
          await handle.table.put(st.sessionId, cur)
          this.domainHealthy = true
        } catch (e) {
          this.noteDomainError(e)
        }
      }).catch((e: unknown) => {
        this.noteDomainError(e)
      })
    }
  }

  /** 等待所有已排队的会话串行任务（含 schedulePersist 合并落盘与 attach 迁移）收敛；空队列立即返回。 */
  async drain(): Promise<void> {
    for (let round = 0; round < 100; round += 1) {
      const pending = Array.from(this.chains.values())
      if (pending.length === 0) return
      await Promise.allSettled(pending)
      await Promise.resolve()
      const stillPending = Array.from(this.chains.values())
      if (stillPending.length === 0) return
      if (stillPending.length === pending.length && stillPending.every((p, i) => p === pending[i])) return
    }
  }

  async detachDomain(expected?: SessionDomainHandle): Promise<void> {
    // 先排空在途落盘/迁移任务再关闭域句柄，避免关域后仍写入或与宿主卸载竞态。
    await this.drain()
    const current = this.domain
    if (!current) return
    // 传入 expected 时仅卸载“仍属于该代际”的句柄：若新句柄已替换旧句柄，旧代际清理不得误关新域。
    if (expected && current !== expected) return
    this.domain = null
    this.domainHealthy = true
    try {
      await current.close()
    } catch (e) {
      this.deps.logger.warn('workflow.domain_close_failed', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  validSid(sid: string): boolean {
    return typeof sid === 'string' && SESSION_ID_RE.test(sid)
  }

  withSession<T>(sid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sid) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(sid, tail)
    void tail.finally(() => {
      if (this.chains.get(sid) === tail) this.chains.delete(sid)
    })
    return run
  }

  get(sid: string): WorkflowState | undefined {
    return this.states.get(sid)
  }
  set(sid: string, state: WorkflowState): void {
    this.states.set(sid, state)
  }

  private statePath(sid: string): string {
    return sessionFilePath(this.deps.paths, safeFileStem(sid))
  }

  private readDomain(sid: string): WorkflowState | undefined {
    const d = this.domain
    if (!d) return undefined
    try {
      const state = d.table.get(sid)
      return state && state.sessionId === sid ? state : undefined
    } catch (e) {
      this.noteDomainError(e)
      return undefined
    }
  }

  private async importToDomain(sid: string, state: WorkflowState): Promise<void> {
    const d = this.domain
    if (!d) return
    try {
      await d.table.put(sid, state)
      this.domainHealthy = true
    } catch (e) {
      this.noteDomainError(e)
    }
  }

  async load(sid: string): Promise<WorkflowState> {
    const cached = this.states.get(sid)
    if (cached) return cached
    const fromDomain = this.readDomain(sid)
    if (fromDomain) {
      this.states.set(sid, fromDomain)
      return fromDomain
    }
    const p = this.statePath(sid)
    let raw: string | null = null
    try {
      raw = await this.deps.files.readText(p)
    } catch (e) {
      this.deps.logger.warn('workflow.state_read_failed', { sessionId: sid, error: (e as Error).message })
    }
    if (raw === null) {
      const st = createWorkflowState(sid, this.deps.clock.now(), this.deps.defaultMode())
      this.states.set(sid, st)
      return st
    }
    let parsed: WorkflowState | null = null
    if (Buffer.byteLength(raw, 'utf8') <= MAX_STATE_BYTES) {
      try {
        parsed = parseWorkflowState(JSON.parse(raw), sid)
      } catch {
        parsed = null
      }
    }
    if (!parsed) {
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_STATE_CORRUPT', corr, '会话工作流状态损坏或超限', sid)
      this.deps.logger.warn('workflow.state_corrupt', { sessionId: sid, correlationId: corr })
      try {
        const q = `${this.deps.paths.quarantineDir}/session-${safeFileStem(sid)}-${this.deps.clock.now()}.json`
        await this.deps.files.mkdirp(this.deps.paths.quarantineDir)
        await this.deps.files.rename(p, q)
      } catch {
        /* ignore */
      }
      const st = createWorkflowState(sid, this.deps.clock.now(), this.deps.defaultMode())
      this.states.set(sid, st)
      return st
    }
    this.states.set(sid, parsed)
    await this.importToDomain(sid, parsed)
    return parsed
  }

  async persist(state: WorkflowState): Promise<Result<WorkflowState>> {
    const before = this.states.get(state.sessionId)
    const text = JSON.stringify(state)
    if (Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) return fail('PSTACK_STATE_IO', undefined, '状态超过 16 KiB 上限')
    const domain = this.domain
    let domainErr: unknown
    if (domain) {
      try {
        await domain.table.put(state.sessionId, state)
        this.domainHealthy = true
        this.lastDomainError = undefined
      } catch (e) {
        domainErr = e
        this.noteDomainError(e)
      }
    }
    let fileErr: unknown
    try {
      await this.deps.files.mkdirp(this.deps.paths.sessionsDir)
      await this.deps.files.writeTextAtomic(this.statePath(state.sessionId), text)
    } catch (e) {
      fileErr = e
    }
    // 仅当写盘期间缓存未被同步检查点替换时回写，避免旧快照覆盖新状态（updatedAt 可能同毫秒，不能只比时间）。
    if (this.states.get(state.sessionId) === before) this.states.set(state.sessionId, state)
    if (domainErr && fileErr) {
      const msg = `storageDomain: ${errorText(domainErr)}; file: ${errorText(fileErr)}`
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_STATE_IO', corr, msg, state.sessionId)
      this.deps.logger.warn('workflow.state_write_failed', { correlationId: corr, error: msg })
      return fail('PSTACK_STATE_IO', undefined, msg)
    }
    if (domainErr) {
      this.deps.logger.warn('workflow.state_file_fallback', {
        sessionId: state.sessionId,
        error: errorText(domainErr),
      })
      return ok(state)
    }
    if (fileErr) {
      if (domain) {
        this.deps.logger.warn('workflow.file_mirror_failed', {
          sessionId: state.sessionId,
          error: errorText(fileErr),
        })
        return ok(state)
      }
      const corr = correlationId()
      const msg = errorText(fileErr)
      this.deps.observability.recordError('PSTACK_STATE_IO', corr, msg, state.sessionId)
      this.deps.logger.warn('workflow.state_write_failed', { correlationId: corr, error: msg })
      return fail('PSTACK_STATE_IO', undefined, msg)
    }
    return ok(state)
  }

  /** 合并同步状态变更的持久化写（执行时总是写最新内存态）。 */
  schedulePersist(sessionId: string): void {
    if (this.persistScheduled.has(sessionId)) return
    this.persistScheduled.add(sessionId)
    void this.withSession(sessionId, async () => {
      this.persistScheduled.delete(sessionId)
      const latest = this.states.get(sessionId)
      if (latest) {
        const saved = await this.persist(latest)
        if (!saved.ok) this.deps.logger.warn('workflow.state_persist_failed', { sessionId })
      }
    }).catch((e) => {
      this.persistScheduled.delete(sessionId)
      this.deps.logger.warn('workflow.state_persist_failed', { sessionId, error: e instanceof Error ? e.message : String(e) })
    })
  }

  resetMemory(): void {
    this.states.clear()
    this.persistScheduled.clear()
  }
}
