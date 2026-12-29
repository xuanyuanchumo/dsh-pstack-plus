/** DelegateOutcome 统一构建（运行中/完成共用路由字段与预设通道标注，ADR-010）。 */
import type { ResolvedRolePick } from './role-service.js'
import type { DelegateOutcome } from './delegation-types.js'
import type { SpawnHandle } from './ports.js'

export type RouteOutcomeFields = Pick<DelegateOutcome, 'route' | 'configuredRoute' | 'via' | 'degraded' | 'provider' | 'model' | 'effort'>

/** 从角色解析结果提取稳定路由字段（含 route 型 provider/model/effort）。 */
export function routeOutcomeFields(pick: ResolvedRolePick): RouteOutcomeFields {
  return {
    route: pick.effectiveSummary,
    configuredRoute: pick.configuredText,
    via: pick.resolution.via,
    degraded: pick.resolution.degraded,
    ...(pick.picked.kind === 'route'
      ? {
          provider: pick.picked.provider,
          model: pick.picked.model,
          ...(pick.picked.effort ? { effort: pick.picked.effort } : {}),
        }
      : {}),
  }
}

export interface OutcomeBuildInput {
  rid: string
  name: string
  role: string
  panelIndex?: number
  preset: string
  handle: Pick<SpawnHandle, 'childId' | 'runId' | 'presetMode' | 'presetReason'>
  routeFields: RouteOutcomeFields
  status: 'completed' | 'running'
  durationMs: number
  timeoutMs: number
  extras?: { summary?: string; output?: unknown; stopReason?: string }
}

/** 构建 completed/running 结果；可选字段仅在存在时写入，避免 undefined 污染 JSON。 */
export function buildDelegateOutcome(input: OutcomeBuildInput): DelegateOutcome {
  const { handle, routeFields, extras = {} } = input
  return {
    rid: input.rid,
    name: input.name,
    role: input.role,
    ...(input.panelIndex !== undefined ? { panelIndex: input.panelIndex } : {}),
    preset: input.preset,
    ...(handle.presetMode ? { presetMode: handle.presetMode } : {}),
    ...(handle.presetReason ? { presetReason: handle.presetReason } : {}),
    status: input.status,
    ...(handle.childId ? { childId: handle.childId } : {}),
    ...(handle.runId ? { runId: handle.runId } : {}),
    ...routeFields,
    ...(extras.stopReason ? { stopReason: extras.stopReason } : {}),
    ...(extras.summary !== undefined ? { summary: extras.summary } : {}),
    ...(extras.output !== undefined ? { output: extras.output } : {}),
    durationMs: input.durationMs,
    timeoutMs: input.timeoutMs,
  }
}
