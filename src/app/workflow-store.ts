/**
 * 会话工作流状态存储层：内存缓存 + 串行队列 + 原子文件侧车 + 损坏隔离。
 * 同步检查点入口在内存推进后调用 schedulePersist 合并落盘；persist 执行时总是写调用方传入的最新快照且不回退更新缓存。
 */
import { MAX_STATE_BYTES, SESSION_ID_RE } from '../shared/constants.js'
import { correlationId, fail, ok, type Result } from '../shared/errors.js'
import { safeFileStem } from '../shared/util.js'
import { createWorkflowState, parseWorkflowState, type WorkflowState } from '../domain/workflow/checkpoint.js'
import { sessionFilePath, type AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort } from './ports.js'
import type { ObservabilityService } from './observability.js'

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

  constructor(private readonly deps: WorkflowStoreDeps) {}

  validSid(sid: string): boolean {
    return typeof sid === 'string' && SESSION_ID_RE.test(sid)
  }

  withSession<T>(sid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sid) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.chains.set(sid, tail)
    void tail.finally(() => { if (this.chains.get(sid) === tail) this.chains.delete(sid) })
    return run
  }

  get(sid: string): WorkflowState | undefined { return this.states.get(sid) }
  set(sid: string, state: WorkflowState): void { this.states.set(sid, state) }

  private statePath(sid: string): string {
    return sessionFilePath(this.deps.paths, safeFileStem(sid))
  }

  async load(sid: string): Promise<WorkflowState> {
    const cached = this.states.get(sid)
    if (cached) return cached
    const p = this.statePath(sid)
    let raw: string | null = null
    try { raw = await this.deps.files.readText(p) } catch (e) {
      this.deps.logger.warn('workflow.state_read_failed', { sessionId: sid, error: (e as Error).message })
    }
    if (raw === null) {
      const st = createWorkflowState(sid, this.deps.clock.now(), this.deps.defaultMode())
      this.states.set(sid, st)
      return st
    }
    let parsed: WorkflowState | null = null
    if (Buffer.byteLength(raw, 'utf8') <= MAX_STATE_BYTES) {
      try { parsed = parseWorkflowState(JSON.parse(raw), sid) } catch { parsed = null }
    }
    if (!parsed) {
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_STATE_CORRUPT', corr, '会话工作流状态损坏或超限', sid)
      this.deps.logger.warn('workflow.state_corrupt', { sessionId: sid, correlationId: corr })
      try {
        const q = `${this.deps.paths.quarantineDir}/session-${safeFileStem(sid)}-${this.deps.clock.now()}.json`
        await this.deps.files.mkdirp(this.deps.paths.quarantineDir)
        await this.deps.files.rename(p, q)
      } catch { /* ignore */ }
      const st = createWorkflowState(sid, this.deps.clock.now(), this.deps.defaultMode())
      this.states.set(sid, st)
      return st
    }
    this.states.set(sid, parsed)
    return parsed
  }

  async persist(state: WorkflowState): Promise<Result<WorkflowState>> {
    const before = this.states.get(state.sessionId)
    try {
      const text = JSON.stringify(state)
      if (Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) return fail('PSTACK_STATE_IO', undefined, '状态超过 16 KiB 上限')
      await this.deps.files.mkdirp(this.deps.paths.sessionsDir)
      await this.deps.files.writeTextAtomic(this.statePath(state.sessionId), text)
      // 仅当写盘期间缓存未被同步检查点替换时回写，避免旧快照覆盖新状态（updatedAt 可能同毫秒，不能只比时间）。
      if (this.states.get(state.sessionId) === before) this.states.set(state.sessionId, state)
      return ok(state)
    } catch (e) {
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_STATE_IO', corr, e instanceof Error ? e.message : String(e), state.sessionId)
      this.deps.logger.warn('workflow.state_write_failed', { correlationId: corr, error: e instanceof Error ? e.message : String(e) })
      if (this.states.get(state.sessionId) === before) this.states.set(state.sessionId, state)
      return fail('PSTACK_STATE_IO', undefined, e instanceof Error ? e.message : String(e))
    }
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