/** 预算变换（纯函数，解析期应用，不写回配置）。 */
import { BUDGET_OFFSET, EFFORTS, type Budget, type Effort } from '../../shared/constants.js'

export function effortIndex(e: Effort): number {
  return EFFORTS.indexOf(e)
}

export function isEffort(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v)
}

/** shift(e,b) = E[min(3, max(0, i(e) + s(b)))] —— 封闭、单调、非破坏。 */
export function shiftEffort(e: Effort, budget: Budget): Effort {
  const i = effortIndex(e)
  const s = BUDGET_OFFSET[budget] ?? 0
  const idx = Math.min(EFFORTS.length - 1, Math.max(0, i + s))
  return EFFORTS[idx]
}

export interface EffortCheck {
  ok: boolean
  effort?: Effort
  reason?: 'UNSUPPORTED' | 'NO_EFFORT_SUPPORT' | 'INVALID_EFFORT'
  available: string[]
}

/**
 * 校验存储的基础 effort 在当前预算与模型可用集合下是否合法。
 * - efforts 为空集：只允许未指定 effort（返回 undefined）。
 * - 未指定 effort：始终合法（交给 host 默认）。
 * - 指定 effort：shift 后必须落在模型 efforts 集合中。
 */
export function checkEffort(baseEffort: Effort | undefined, budget: Budget, modelEfforts: readonly string[]): EffortCheck {
  const available = [...modelEfforts]
  if (baseEffort === undefined) return { ok: true, effort: undefined, available }
  if (!isEffort(baseEffort)) return { ok: false, reason: 'INVALID_EFFORT', available }
  if (modelEfforts.length === 0) return { ok: false, reason: 'NO_EFFORT_SUPPORT', available }
  const shifted = shiftEffort(baseEffort, budget)
  if (!modelEfforts.includes(shifted)) return { ok: false, reason: 'UNSUPPORTED', available }
  return { ok: true, effort: shifted, available }
}
