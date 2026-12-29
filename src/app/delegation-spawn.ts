/** 子代理派发请求构建（纯函数）：组合角色/persona 前缀、路由与超时，隔离宿主请求契约。 */
import { clamp } from '../shared/util.js'
import { composePrompt } from '../domain/delegation/ledger.js'
import type { SpawnRequest } from './ports.js'

export interface SpawnBuildInput {
  parentAgent: unknown
  parentSessionId: string
  roleKey: string
  prompt: string
  panelIndex?: number
  preset: string
  picked: { kind: string; provider?: string; model?: string; effort?: string }
  name: string
  maxDepth: number
  signal: AbortSignal
}

export function buildSpawnRequest(input: SpawnBuildInput): SpawnRequest {
  const { picked } = input
  return {
    parentAgent: input.parentAgent,
    parentSessionId: input.parentSessionId,
    prompt: composePrompt(input.roleKey, input.prompt, input.panelIndex),
    agentPreset: input.preset,
    ...(picked.kind === 'route'
      ? {
          agentOptions: {
            ...(picked.provider !== undefined ? { provider: picked.provider } : {}),
            ...(picked.model !== undefined ? { model: picked.model } : {}),
            ...(picked.effort ? { reasoningEffort: picked.effort } : {}),
          },
        }
      : {}),
    label: input.name,
    maxDepth: input.maxDepth,
    signal: input.signal,
  }
}

export const DEFAULT_TIMEOUT_MS = 120_000
export const MIN_TIMEOUT_MS = 5_000
export const MAX_TIMEOUT_MS = 600_000

export function clampTimeoutMs(value: number | undefined): number {
  return clamp(Math.floor(value ?? DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
}
