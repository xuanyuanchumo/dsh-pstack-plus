/**
 * WorkflowService：会话工作流模式（on/off）、检查点提醒的准备/提交、压缩待办与错误记录。
 * 存储：sessions/<stem>.json（原子写、损坏隔离回退；0.3.0-rc.5 以文件存储为准）。
 * 并发：同一会话内的状态变更串行；提醒采用 prepare→(host inject)→commit 两阶段，避免重复注入。
 */
import { MAX_STATE_BYTES, SESSION_ID_RE } from '../shared/constants.js'
import { correlationId, fail, ok, type Result } from '../shared/errors.js'
import { nowIso, safeFileStem } from '../shared/util.js'
import {
  applyReminder, briefState, composeReminder, createWorkflowState, evaluateCheckpoint, parseWorkflowState,
  pushRecentError, usagePercent,
  type BriefWorkflowState, type CheckpointTrigger, type WorkflowState,
} from '../domain/workflow/checkpoint.js'
import { sessionFilePath, type AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, Settings } from './ports.js'
import type { ObservabilityService } from './observability.js'

export interface ReminderPreparation {
  inject: boolean
  text?: string
  trigger?: CheckpointTrigger
  reason: string
}

interface PendingReminder { trigger: CheckpointTrigger; turn: number; step: number; reason: string }

export class WorkflowService {
  private readonly states = new Map<string, WorkflowState>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly pending = new Map<string, PendingReminder>()
  /** 当前轮次要注入到 runtime-context 的提醒文本（sync 读，供 systemPrompt.context 使用）。 */
  private readonly activeReminders = new Map<string, { turn: number; text: string }>()

  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      observability: ObservabilityService
      logger: LoggerPort
      settings: () => Settings
    },
  ) {}

  private defaultMode(): 'on' | 'off' {
    const w = this.deps.settings().workflow
    return w.enabled ? w.defaultMode : 'off'
  }

  private validSid(sid: string): boolean {
    return typeof sid === 'string' && SESSION_ID_RE.test(sid)
  }

  private withSession<T>(sid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sid) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.chains.set(sid, tail)
    void tail.finally(() => { if (this.chains.get(sid) === tail) this.chains.delete(sid) })
    return run
  }

  private statePath(sid: string): string {
    return sessionFilePath(this.deps.paths, safeFileStem(sid))
  }

  private async readState(sid: string): Promise<WorkflowState> {
    const cached = this.states.get(sid)
    if (cached) return cached
    const p = this.statePath(sid)
    let raw: string | null = null
    try { raw = await this.deps.files.readText(p) } catch (e) {
      this.deps.logger.warn('workflow.state_read_failed', { sessionId: sid, error: (e as Error).message })
    }
    if (raw === null) {
      const st = createWorkflowState(sid, this.deps.clock.now(), this.defaultMode())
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
      const st = createWorkflowState(sid, this.deps.clock.now(), this.defaultMode())
      this.states.set(sid, st)
      return st
    }
    this.states.set(sid, parsed)
    return parsed
  }

  private async writeState(state: WorkflowState): Promise<Result<WorkflowState>> {
    try {
      const text = JSON.stringify(state)
      if (Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) return fail('PSTACK_STATE_IO', undefined, '状态超过 16 KiB 上限')
      await this.deps.files.mkdirp(this.deps.paths.sessionsDir)
      await this.deps.files.writeTextAtomic(this.statePath(state.sessionId), text)
      this.states.set(state.sessionId, state)
      return ok(state)
    } catch (e) {
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_STATE_IO', corr, e instanceof Error ? e.message : String(e), state.sessionId)
      this.deps.logger.warn('workflow.state_write_failed', { correlationId: corr, error: e instanceof Error ? e.message : String(e) })
      this.states.set(state.sessionId, state)
      return fail('PSTACK_STATE_IO', undefined, e instanceof Error ? e.message : String(e))
    }
  }

  async load(sessionId: string): Promise<WorkflowState> {
    if (!this.validSid(sessionId)) return createWorkflowState('invalid', this.deps.clock.now(), 'off')
    return this.withSession(sessionId, () => this.readState(sessionId))
  }

  async getMode(sessionId: string): Promise<'on' | 'off'> {
    if (!this.validSid(sessionId)) return 'off'
    return (await this.load(sessionId)).mode
  }

  async status(sessionId: string): Promise<{ available: boolean; sessionId: string; state: BriefWorkflowState }> {
    const s = await this.load(sessionId)
    return { available: this.deps.settings().workflow.enabled, sessionId, state: briefState(s) }
  }

  async setMode(sessionId: string, mode: 'on' | 'off'): Promise<Result<{ mode: 'on' | 'off'; state: BriefWorkflowState }>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID', undefined, '无效的会话 ID')
    if (mode === 'on' && !this.deps.settings().workflow.enabled) return fail('PSTACK_MODE_UNAVAILABLE', undefined, 'workflow.enabled=false')
    return this.withSession(sessionId, async () => {
      const cur = await this.readState(sessionId)
      const next: WorkflowState = { ...cur, mode, updatedAt: this.deps.clock.now() }
      if (mode === 'off') { this.pending.delete(sessionId); this.activeReminders.delete(sessionId) }
      const saved = await this.writeState(next)
      this.deps.observability.increment(mode === 'on' ? 'workflow.mode_on' : 'workflow.mode_off')
      this.deps.observability.audit({ action: mode === 'on' ? 'workflow.mode_on' : 'workflow.mode_off', actor: 'command', target: sessionId, ok: saved.ok })
      if (!saved.ok) return fail('PSTACK_STATE_IO', undefined, '模式已在本会话生效，但未能持久化；重启后可能恢复为默认')
      return ok({ mode, state: briefState(next) })
    })
  }

  /**
   * 第一阶段：判定是否应注入，并登记 pending。返回 inject=true 时调用方必须二选一：
   * commitReminder（注入成功后）或 abortReminder（注入失败/被取消）。
   */
  async prepareReminder(
    sessionId: string,
    input: { turn: number; step: number; usagePercent?: number; usedTokens?: number; contextWindow?: number; force?: 'compact' },
  ): Promise<ReminderPreparation> {
    if (!this.validSid(sessionId)) return { inject: false, reason: 'invalid session id' }
    if (!this.deps.settings().workflow.enabled) return { inject: false, reason: 'workflow disabled' }
    return this.withSession(sessionId, async () => {
      if (this.pending.has(sessionId)) return { inject: false, reason: 'reminder already in flight for this session' }
      const state = await this.readState(sessionId)
      if (state.mode !== 'on') return { inject: false, reason: 'mode is off' }
      const w = this.deps.settings().workflow
      const pct = input.usagePercent ?? usagePercent(input.usedTokens, input.contextWindow)
      const decision = evaluateCheckpoint({
        mode: state.mode, turn: input.turn, step: input.step,
        ...(pct !== undefined ? { contextUsagePercent: pct } : {}),
        remindersUsed: state.remindersUsed,
        ...(state.lastReminderTurn !== undefined ? { lastReminderTurn: state.lastReminderTurn } : {}),
        ...(state.lastReminderStep !== undefined ? { lastReminderStep: state.lastReminderStep } : {}),
        maxReminders: w.maxRemindersPerSession,
        config: { firstTurns: w.firstTurns, firstUsagePercent: w.firstUsagePercent, intervalTurns: w.intervalTurns },
        compactPending: state.compactPending === true,
        ...(input.force ? { force: input.force } : {}),
      })
      if (!decision.shouldInject || !decision.trigger) return { inject: false, reason: decision.reason }
      this.pending.set(sessionId, { trigger: decision.trigger, turn: input.turn, step: input.step, reason: decision.reason })
      return { inject: true, text: composeReminder(state, decision.trigger, decision.reason), trigger: decision.trigger, reason: decision.reason }
    })
  }

  /** 第二阶段（成功）：仅当 host 确认注入成功时调用，推进计数并落盘。 */
  async commitReminder(sessionId: string): Promise<Result<BriefWorkflowState>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID')
    return this.withSession(sessionId, async () => {
      const p = this.pending.get(sessionId)
      this.pending.delete(sessionId)
      if (!p) return fail('PSTACK_INTERNAL', undefined, 'commitReminder 无对应 pending')
      const cur = await this.readState(sessionId)
      let next = applyReminder(cur, p.trigger, p.turn, p.step, this.deps.clock.now())
      const saved = await this.writeState(next)
      this.deps.observability.increment('workflow.reminders')
      if (p.trigger === 'compact') this.deps.observability.increment('workflow.compact_reminders')
      if (!saved.ok) return fail('PSTACK_STATE_IO')
      return ok(briefState(next))
    })
  }

  abortReminder(sessionId: string): void {
    this.pending.delete(sessionId)
  }

  /** 宿主触发上下文压缩时调用：置 compactPending，下个 pre-step 以最高优先级触发一次提醒。 */
  async onCompact(sessionId: string): Promise<void> {
    if (!this.validSid(sessionId) || !this.deps.settings().workflow.enabled) return
    await this.withSession(sessionId, async () => {
      const cur = await this.readState(sessionId)
      if (cur.mode !== 'on') return
      const next: WorkflowState = { ...cur, compactPending: true, updatedAt: this.deps.clock.now() }
      await this.writeState(next)
      this.deps.observability.increment('workflow.compacts')
    })
  }

  /** /pstack-mode compact：手动重置检查点节奏并在下次 pre-step 重新注入。 */
  async resetForCompact(sessionId: string): Promise<Result<BriefWorkflowState>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID', undefined, '无效的会话 ID')
    return this.withSession(sessionId, async () => {
      const cur = await this.readState(sessionId)
      const next: WorkflowState = { ...cur, remindersUsed: 0, lastReminderTurn: undefined, lastReminderStep: undefined, compactPending: true, updatedAt: this.deps.clock.now() }
      this.activeReminders.delete(sessionId)
      const saved = await this.writeState(next)
      if (!saved.ok) return fail('PSTACK_STATE_IO')
      return ok(briefState(next))
    })
  }

  /** 记录本会话最近错误码（供提醒文案与状态面板展示）；非阻塞 best-effort。 */
  recordError(sessionId: string, code: string, corr: string): void {
    if (!this.validSid(sessionId)) return
    const cur = this.states.get(sessionId)
    if (!cur) return
    this.states.set(sessionId, pushRecentError(cur, { at: this.deps.clock.now(), code, correlationId: corr }))
  }

  /**
   * 宿主 pre-step 钩子入口：判定→提交计数→更新本轮 runtime-context 文本（单次调用完成 prepare+commit）。
   * 同一 turn 内多次 step 复用同一文本（宿主 runtime-context 快照按内容去重，不会重复注入）；
   * 进入新 turn 且未触发提醒时清空文本，使宿主自动撤回旧快照。
   */
  async applyStep(sessionId: string, input: { turn: number; step: number; usagePercent?: number; usedTokens?: number; contextWindow?: number }): Promise<ReminderPreparation> {
    if (!this.validSid(sessionId)) return { inject: false, reason: 'invalid session id' }
    if (!this.deps.settings().workflow.enabled) { this.activeReminders.delete(sessionId); return { inject: false, reason: 'workflow disabled' } }
    const prep = await this.prepareReminder(sessionId, input)
    if (prep.inject && prep.text) {
      this.activeReminders.set(sessionId, { turn: input.turn, text: prep.text })
      const committed = await this.commitReminder(sessionId)
      if (!committed.ok) this.deps.logger.warn('workflow.reminder_commit_failed', { sessionId, code: committed.code })
      return prep
    }
    const active = this.activeReminders.get(sessionId)
    if (active && active.turn !== input.turn) this.activeReminders.delete(sessionId)
    // 模式被外部改为 off 时，prepare 返回 mode is off → 清空文本
    if (prep.reason === 'mode is off') this.activeReminders.delete(sessionId)
    return prep
  }

  /** systemPrompt.context 的同步文本提供者。 */
  renderContext(sessionId: string): string {
    return this.activeReminders.get(sessionId)?.text ?? ''
  }

  /** 测试用：清空内存态。 */
  resetMemoryForTest(): void { this.states.clear(); this.pending.clear(); this.activeReminders.clear() }
}