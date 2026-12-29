/**
 * 工作流检查点纯逻辑（10 §4 / 09 §7）：只决定“是否/为何注入提醒”，不做 IO。
 */
import { DEFAULT_CHECKPOINT, MAX_RECENT_ERRORS, SESSION_SCHEMA_VERSION, SESSION_ID_RE } from '../../shared/constants.js'
import { clamp } from '../../shared/util.js'

export interface WorkflowState {
  schemaVersion: 1
  sessionId: string
  mode: 'on' | 'off'
  remindersUsed: number
  lastReminderTurn?: number
  lastReminderStep?: number
  startedAtTurn?: number
  checkpoints: number
  updatedAt: number
  recentErrors: { at: number; code: string; correlationId: string }[]
  /** 宿主压缩事件后置位；下一次成功提醒后清除 */
  compactPending?: boolean
}

export type CheckpointTrigger = 'first-turn-threshold' | 'first-context-threshold' | 'interval-turn' | 'compact' | 'manual'

export interface CheckpointInput {
  mode: 'on' | 'off'
  turn: number
  step: number
  /** 0..100；undefined 表示宿主未提供用量/上限 */
  contextUsagePercent?: number
  remindersUsed: number
  lastReminderTurn?: number
  lastReminderStep?: number
  maxReminders: number
  config?: { firstTurns: number; firstUsagePercent: number; intervalTurns: number }
  /** 压缩事件后置位；注入成功才清零 */
  compactPending?: boolean
  /** 手动触发（/pstack-mode compact） */
  force?: 'compact'
}

export interface CheckpointDecision {
  shouldInject: boolean
  trigger: CheckpointTrigger | null
  reason: string
}

const DEFAULTS = DEFAULT_CHECKPOINT

export function createWorkflowState(sessionId: string, now: number, mode: 'on' | 'off' = 'off'): WorkflowState {
  return { schemaVersion: SESSION_SCHEMA_VERSION, sessionId, mode, remindersUsed: 0, checkpoints: 0, updatedAt: now, recentErrors: [] }
}

/** 防御式解析持久化状态；未知/缺字段的旧状态尽量修复，类型错误或版本不符返回 null。 */
export function parseWorkflowState(raw: unknown, sessionId: string): WorkflowState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.schemaVersion !== SESSION_SCHEMA_VERSION) return null
  if (typeof r.sessionId !== 'string' || r.sessionId !== sessionId || !SESSION_ID_RE.test(sessionId)) return null
  if (r.mode !== 'on' && r.mode !== 'off') return null
  const num = (v: unknown, fb = 0): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fb)
  const recent = Array.isArray(r.recentErrors)
    ? r.recentErrors
        .filter(
          (e): e is { at: number; code: string; correlationId: string } =>
            !!e &&
            typeof e === 'object' &&
            typeof (e as { at?: unknown }).at === 'number' &&
            typeof (e as { code?: unknown }).code === 'string',
        )
        .slice(-MAX_RECENT_ERRORS)
    : []
  return {
    schemaVersion: 1,
    sessionId,
    mode: r.mode,
    remindersUsed: num(r.remindersUsed),
    lastReminderTurn: typeof r.lastReminderTurn === 'number' ? Math.floor(r.lastReminderTurn) : undefined,
    lastReminderStep: typeof r.lastReminderStep === 'number' ? Math.floor(r.lastReminderStep) : undefined,
    startedAtTurn: typeof r.startedAtTurn === 'number' ? Math.floor(r.startedAtTurn) : undefined,
    checkpoints: num(r.checkpoints),
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
    recentErrors: recent.map((e) => ({ at: e.at, code: e.code, correlationId: String(e.correlationId ?? '') })),
    ...(r.compactPending === true ? { compactPending: true } : {}),
  }
}

/** 由上下文用量百分比；任一缺失返回 undefined（视为未知，不触发阈值）。 */
export function usagePercent(usedTokens: number | undefined, contextWindow: number | undefined): number | undefined {
  if (!usedTokens || !contextWindow || usedTokens <= 0 || contextWindow <= 0) return undefined
  return clamp((usedTokens / contextWindow) * 100, 0, 100)
}

/**
 * - 检查点判定（纯函数）：
 * - mode=off 永不注入；
 * - 常规触发任一 turn 最多 1 次；compact（宿主压缩/手动重置）可补偿覆盖同 turn 的旧提醒；最多 maxReminders 次；
 * - 首次：turn≥firstTurns 或 usage≥firstUsagePercent；
 * - 周期：与上次注入间隔 ≥ intervalTurns 个 turn；
 * - compact 事件触发一次（在预算内，压缩后旧 runtime-context 已失效，必须允许同 turn 重注入）。
 */
export function evaluateCheckpoint(input: CheckpointInput): CheckpointDecision {
  if (input.mode !== 'on') return { shouldInject: false, trigger: null, reason: 'mode is off' }
  const cfg = input.config ?? DEFAULTS
  const turn = Math.max(1, Math.floor(input.turn))
  if (input.remindersUsed >= input.maxReminders)
    return { shouldInject: false, trigger: null, reason: `reached max reminders (${input.maxReminders})` }
  if (input.force === 'compact' || input.compactPending) {
    return { shouldInject: true, trigger: 'compact', reason: 'context compacted; re-inject workflow reminder' }
  }
  if (input.lastReminderTurn === turn) return { shouldInject: false, trigger: null, reason: 'already injected this turn' }
  if (input.remindersUsed === 0) {
    if (turn >= cfg.firstTurns)
      return { shouldInject: true, trigger: 'first-turn-threshold', reason: `first checkpoint at turn ${turn} (>= ${cfg.firstTurns})` }
    if (input.contextUsagePercent !== undefined && input.contextUsagePercent >= cfg.firstUsagePercent) {
      return {
        shouldInject: true,
        trigger: 'first-context-threshold',
        reason: `first checkpoint at ${input.contextUsagePercent.toFixed(1)}% (>= ${cfg.firstUsagePercent}%)`,
      }
    }
    return { shouldInject: false, trigger: null, reason: 'below first thresholds' }
  }
  if (input.lastReminderTurn !== undefined && turn - input.lastReminderTurn >= cfg.intervalTurns) {
    return {
      shouldInject: true,
      trigger: 'interval-turn',
      reason: `${turn - input.lastReminderTurn} turns since last reminder (>= ${cfg.intervalTurns})`,
    }
  }
  return { shouldInject: false, trigger: null, reason: 'within interval' }
}

/** 注入成功后推进状态；返回新对象（不可变）。任意一次成功注入都会消费 compactPending 标记。 */
export function applyReminder(state: WorkflowState, trigger: CheckpointTrigger, turn: number, step: number, now: number): WorkflowState {
  const { compactPending: _consumed, ...rest } = state
  return {
    ...rest,
    remindersUsed: state.remindersUsed + 1,
    lastReminderTurn: turn,
    lastReminderStep: step,
    startedAtTurn: state.startedAtTurn ?? turn,
    checkpoints: state.checkpoints + 1,
    updatedAt: now,
  }
}

/** 统一检查点消息文案（≤1200 字符预算，含触发原因与最多 3 条关键约束）。 */
export function composeReminder(state: WorkflowState, trigger: CheckpointTrigger, reason: string): string {
  const head = 'pstack-plus 工作流提醒（仅内部检查点，不需要向用户复述）'
  const lines = [
    `[${head}] 触发：${trigger}（${reason}）；本会话累计 ${state.checkpoints + 1} 次。`,
    '约束：1) 角色路由/预算由配置决定，不要改用宿主原生 subagent 工具或猜测模型名；',
    '2) 委派必须用 pstack_subagent，并在派发前用 pstack_roles / pstack_models 核对路由与 effort；',
    '3) 脚本仅通过 pstack_script 白名单执行；工作流/角色/预算调整统一走 pstack_setup；',
    '4) 若已偏离计划，先回到检查点：当前目标、已完成项、未决风险、下一步。',
  ]
  return lines.join('\n').slice(0, 1200)
}

export function pushRecentError(state: WorkflowState, entry: { at: number; code: string; correlationId: string }): WorkflowState {
  return { ...state, recentErrors: [...state.recentErrors, entry].slice(-MAX_RECENT_ERRORS), updatedAt: entry.at }
}

export interface BriefWorkflowState {
  mode: 'on' | 'off'
  remindersUsed: number
  checkpoints: number
  lastReminderTurn?: number
  startedAtTurn?: number
  compactPending?: boolean
  recentErrors: number
}

export function briefState(s: WorkflowState): BriefWorkflowState {
  return {
    mode: s.mode,
    remindersUsed: s.remindersUsed,
    checkpoints: s.checkpoints,
    ...(s.lastReminderTurn === undefined ? {} : { lastReminderTurn: s.lastReminderTurn }),
    ...(s.startedAtTurn === undefined ? {} : { startedAtTurn: s.startedAtTurn }),
    compactPending: s.compactPending === true,
    recentErrors: s.recentErrors.length,
  }
}
