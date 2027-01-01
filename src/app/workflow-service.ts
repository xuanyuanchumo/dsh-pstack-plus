/**
 * WorkflowService：会话工作流模式（on/off）、检查点提醒的准备/提交、压缩待办与错误记录。
 * 存储：优先宿主 storageDomain 并镜像文件侧车；不可用时文件侧车原子写/损坏隔离回退。
 * 并发：同一会话内的状态变更串行；提醒采用 prepare→(host inject)→commit 两阶段，避免重复注入。
 */
import { fail, ok, type Result } from '../shared/errors.js'
import {
  applyReminder,
  briefState,
  composeReminder,
  createWorkflowState,
  evaluateCheckpoint,
  pushRecentError,
  usagePercent,
  type BriefWorkflowState,
  type CheckpointTrigger,
  type WorkflowState,
} from '../domain/workflow/checkpoint.js'
import { WorkflowStore, type WorkflowStorageStatus } from './workflow-store.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, Settings } from './ports.js'
import type { ObservabilityService } from './observability.js'

export interface ReminderPreparation {
  inject: boolean
  text?: string
  trigger?: CheckpointTrigger
  reason: string
}

export type ModeChangeSource = 'ui' | 'command' | 'tool'
export type ModeChangeListener = (sessionId: string, mode: 'on' | 'off', source: ModeChangeSource) => void

interface PendingReminder {
  trigger: CheckpointTrigger
  turn: number
  step: number
  reason: string
}

export class WorkflowService {
  private readonly store: WorkflowStore
  private readonly pending = new Map<string, PendingReminder>()
  private readonly modeListeners = new Set<ModeChangeListener>()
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
  ) {
    this.store = new WorkflowStore({
      files: deps.files,
      clock: deps.clock,
      paths: deps.paths,
      observability: deps.observability,
      logger: deps.logger,
      defaultMode: () => this.defaultMode(),
    })
  }

  private defaultMode(): 'on' | 'off' {
    const w = this.deps.settings().workflow
    return w.enabled ? w.defaultMode : 'off'
  }

  private validSid(sid: string): boolean {
    return this.store.validSid(sid)
  }

  storageStatus(): WorkflowStorageStatus {
    return this.store.storageStatus()
  }
  attachSessionDomain(handle: Parameters<WorkflowStore['attachDomain']>[0]): void {
    this.store.attachDomain(handle)
  }
  async detachSessionDomain(expected?: Parameters<WorkflowStore['detachDomain']>[0]): Promise<void> {
    await this.store.detachDomain(expected)
  }
  async dispose(): Promise<void> {
    await this.store.detachDomain()
  }

  /** 订阅模式切换（tool restriction 等宿主侧联动）；返回取消订阅函数。 */
  onModeChange(listener: ModeChangeListener): () => void {
    this.modeListeners.add(listener)
    return () => {
      this.modeListeners.delete(listener)
    }
  }

  private emitModeChange(sessionId: string, mode: 'on' | 'off', source: ModeChangeSource): void {
    for (const listener of Array.from(this.modeListeners)) {
      try {
        listener(sessionId, mode, source)
      } catch (e) {
        this.deps.logger.warn('workflow.mode_listener_failed', { sessionId, error: e instanceof Error ? e.message : String(e) })
      }
    }
  }

  async load(sessionId: string): Promise<WorkflowState> {
    if (!this.validSid(sessionId)) return createWorkflowState('invalid', this.deps.clock.now(), 'off')
    return this.store.withSession(sessionId, () => this.store.load(sessionId))
  }

  async getMode(sessionId: string): Promise<'on' | 'off'> {
    if (!this.validSid(sessionId)) return 'off'
    return (await this.load(sessionId)).mode
  }

  async status(sessionId: string): Promise<{ available: boolean; sessionId: string; state: BriefWorkflowState }> {
    const s = await this.load(sessionId)
    return { available: this.deps.settings().workflow.enabled, sessionId, state: briefState(s) }
  }

  async setMode(
    sessionId: string,
    mode: 'on' | 'off',
    source: ModeChangeSource = 'command',
  ): Promise<Result<{ mode: 'on' | 'off'; state: BriefWorkflowState }>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID', undefined, '无效的会话 ID')
    if (mode === 'on' && !this.deps.settings().workflow.enabled) return fail('PSTACK_MODE_UNAVAILABLE', undefined, 'workflow.enabled=false')
    return this.store.withSession(sessionId, async () => {
      const cur = await this.store.load(sessionId)
      const next: WorkflowState = { ...cur, mode, updatedAt: this.deps.clock.now() }
      if (mode === 'off') {
        this.pending.delete(sessionId)
        this.activeReminders.delete(sessionId)
      }
      const saved = await this.store.persist(next)
      this.deps.observability.increment(mode === 'on' ? 'workflow.mode_on' : 'workflow.mode_off')
      this.deps.observability.audit({
        action: mode === 'on' ? 'workflow.mode_on' : 'workflow.mode_off',
        actor: source,
        target: sessionId,
        ok: saved.ok,
      })
      // 即使落盘失败，当前进程内模式已生效；必须同步宿主工具收拢，避免提示词与工具面不一致。
      this.emitModeChange(sessionId, mode, source)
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
    return this.store.withSession(sessionId, async () => {
      if (this.pending.has(sessionId)) return { inject: false, reason: 'reminder already in flight for this session' }
      const state = await this.store.load(sessionId)
      if (state.mode !== 'on') return { inject: false, reason: 'mode is off' }
      const w = this.deps.settings().workflow
      const pct = input.usagePercent ?? usagePercent(input.usedTokens, input.contextWindow)
      const decision = evaluateCheckpoint({
        mode: state.mode,
        turn: input.turn,
        step: input.step,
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
      return {
        inject: true,
        text: composeReminder(state, decision.trigger, decision.reason),
        trigger: decision.trigger,
        reason: decision.reason,
      }
    })
  }

  /** 第二阶段（成功）：仅当 host 确认注入成功时调用，推进计数并落盘。 */
  async commitReminder(sessionId: string): Promise<Result<BriefWorkflowState>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID')
    return this.store.withSession(sessionId, async () => {
      const p = this.pending.get(sessionId)
      this.pending.delete(sessionId)
      if (!p) return fail('PSTACK_INTERNAL', undefined, 'commitReminder 无对应 pending')
      const cur = await this.store.load(sessionId)
      let next = applyReminder(cur, p.trigger, p.turn, p.step, this.deps.clock.now())
      const saved = await this.store.persist(next)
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
    await this.store.withSession(sessionId, async () => {
      const cur = await this.store.load(sessionId)
      if (cur.mode !== 'on') return
      const next: WorkflowState = { ...cur, compactPending: true, updatedAt: this.deps.clock.now() }
      await this.store.persist(next)
      this.deps.observability.increment('workflow.compacts')
    })
  }

  /** /pstack-mode compact：手动重置检查点节奏并在下次 pre-step 重新注入。 */
  async resetForCompact(sessionId: string): Promise<Result<BriefWorkflowState>> {
    if (!this.validSid(sessionId)) return fail('PSTACK_ARG_INVALID', undefined, '无效的会话 ID')
    return this.store.withSession(sessionId, async () => {
      const cur = await this.store.load(sessionId)
      const next: WorkflowState = {
        ...cur,
        remindersUsed: 0,
        lastReminderTurn: undefined,
        lastReminderStep: undefined,
        compactPending: true,
        updatedAt: this.deps.clock.now(),
      }
      this.activeReminders.delete(sessionId)
      const saved = await this.store.persist(next)
      if (!saved.ok) return fail('PSTACK_STATE_IO')
      return ok(briefState(next))
    })
  }

  /** 记录本会话最近错误码（供提醒文案与状态面板展示）；非阻塞 best-effort。 */
  recordError(sessionId: string, code: string, corr: string): void {
    if (!this.validSid(sessionId)) return
    const cur = this.store.get(sessionId)
    if (!cur) return
    this.store.set(sessionId, pushRecentError(cur, { at: this.deps.clock.now(), code, correlationId: corr }))
    this.store.schedulePersist(sessionId)
  }

  /**
   * systemPrompt.context 的同步检查点入口：宿主在装配当前步骤前调用，因此提醒能进入当前步骤而非滞后一步。
   * 状态必须已由 agent/created 预加载（未加载时触发异步加载并本步返回空）；判定/计数先更新内存态，落盘异步合并。
   */
  contextForStep(
    sessionId: string,
    input: { turn: number; step?: number; usagePercent?: number; usedTokens?: number; contextWindow?: number },
  ): ReminderPreparation {
    if (!this.validSid(sessionId)) return { inject: false, reason: 'invalid session id' }
    if (!this.deps.settings().workflow.enabled) {
      this.activeReminders.delete(sessionId)
      return { inject: false, reason: 'workflow disabled' }
    }
    const state = this.store.get(sessionId)
    if (!state) {
      void this.load(sessionId).catch(() => undefined)
      return { inject: false, reason: 'state not loaded' }
    }
    if (state.mode !== 'on') {
      this.activeReminders.delete(sessionId)
      return { inject: false, reason: 'mode is off' }
    }
    if (this.pending.has(sessionId)) {
      const active = this.activeReminders.get(sessionId)
      return {
        inject: false,
        reason: 'reminder already in flight for this session',
        ...(active && active.turn === input.turn ? { text: active.text } : {}),
      }
    }
    const w = this.deps.settings().workflow
    const pct = input.usagePercent ?? usagePercent(input.usedTokens, input.contextWindow)
    const turn = Math.floor(input.turn)
    const decision = evaluateCheckpoint({
      mode: state.mode,
      turn,
      step: input.step ?? 1,
      ...(pct !== undefined ? { contextUsagePercent: pct } : {}),
      remindersUsed: state.remindersUsed,
      ...(state.lastReminderTurn !== undefined ? { lastReminderTurn: state.lastReminderTurn } : {}),
      ...(state.lastReminderStep !== undefined ? { lastReminderStep: state.lastReminderStep } : {}),
      maxReminders: w.maxRemindersPerSession,
      config: { firstTurns: w.firstTurns, firstUsagePercent: w.firstUsagePercent, intervalTurns: w.intervalTurns },
      compactPending: state.compactPending === true,
    })
    if (decision.shouldInject && decision.trigger) {
      const text = composeReminder(state, decision.trigger, decision.reason)
      const next = applyReminder(state, decision.trigger, turn, input.step ?? 1, this.deps.clock.now())
      this.store.set(sessionId, next)
      this.activeReminders.set(sessionId, { turn, text })
      this.deps.observability.increment('workflow.reminders')
      if (decision.trigger === 'compact') this.deps.observability.increment('workflow.compact_reminders')
      this.store.schedulePersist(sessionId)
      return { inject: true, text, trigger: decision.trigger, reason: decision.reason }
    }
    const active = this.activeReminders.get(sessionId)
    if (active && active.turn !== turn) this.activeReminders.delete(sessionId)
    const kept = this.activeReminders.get(sessionId)
    return { inject: false, reason: decision.reason, ...(kept ? { text: kept.text } : {}) }
  }

  /**
   * 宿主 pre-step 钩子入口（无 session 事件时的回退路径）：
   * 判定→提交计数→更新本轮 runtime-context 文本；同一 turn 内复用，进入新 turn 未触发则清空。
   */
  async applyStep(
    sessionId: string,
    input: { turn: number; step: number; usagePercent?: number; usedTokens?: number; contextWindow?: number },
  ): Promise<ReminderPreparation> {
    if (!this.validSid(sessionId)) return { inject: false, reason: 'invalid session id' }
    if (!this.deps.settings().workflow.enabled) {
      this.activeReminders.delete(sessionId)
      return { inject: false, reason: 'workflow disabled' }
    }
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
  resetMemoryForTest(): void {
    this.store.resetMemory()
    this.pending.clear()
    this.activeReminders.clear()
  }
}
