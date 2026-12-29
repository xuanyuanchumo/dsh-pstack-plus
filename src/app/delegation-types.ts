/**
 * DelegationService 的请求/结果结构与错误映射（纯类型与纯函数）。
 */
import type { Budget } from '../shared/constants.js'
import { fail, type Result } from '../shared/errors.js'
import type { ParentRoute } from '../domain/roles/resolve.js'
import type { PresetMode, PresetReason } from './ports.js'

export interface DelegateRequest {
  parentAgent: unknown
  parentSessionId: string
  role: string
  prompt: string
  panelIndex?: number
  preset?: string
  timeoutMs?: number
  background?: boolean
  argsRoute?: { provider?: string; model?: string; effort?: string }
  budgetOverride?: Budget
  parentRoute?: ParentRoute
  signal?: AbortSignal
}

export interface DelegateOutcome {
  rid: string
  name: string
  role: string
  panelIndex?: number
  preset: string
  /** 实际生效的预设通道（native|prompt-fallback|none）与原因（ADR-010）。 */
  presetMode?: PresetMode
  presetReason?: PresetReason
  status: 'completed' | 'running'
  childId?: string
  runId?: string
  route: string
  configuredRoute: string
  via: string
  degraded: boolean
  provider?: string
  model?: string
  effort?: string
  stopReason?: string
  summary?: string
  output?: unknown
  durationMs: number
  timeoutMs: number
}

export function mapSpawnError(err: unknown): Result<never> {
  const msg = err instanceof Error ? err.message : String(err)
  if (/capacity|concurren|active|limit|上限|too many/i.test(msg)) return fail('PSTACK_DELEGATE_CAPACITY', { retryAfterMs: 1500 }, msg)
  if (/depth|嵌套/i.test(msg)) return fail('PSTACK_DELEGATE_DEPTH', undefined, msg)
  if (/preset/i.test(msg)) return fail('PSTACK_DELEGATE_PRESET_UNAVAILABLE', undefined, msg)
  return fail('PSTACK_DELEGATE_SPAWN_FAILED', undefined, msg)
}

export function isCancelledResult(stopReason?: string): boolean {
  return !!stopReason && /cancel|abort|interrupt|取消/i.test(stopReason)
}
