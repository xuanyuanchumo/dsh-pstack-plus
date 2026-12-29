/**
 * 委派预设能力决策（ADR-010）：纯函数，隔离宿主能力探测与降级标注，便于单测。
 * 规则：仅当 provider 声明 capabilities.agentPreset 且不继承父上下文、宿主 agentPresets 已注册同名健康预设时，
 * 才走宿主原生 agentPreset 并跳过 prompt 前缀；其余情况一律受控 prompt 前缀并如实记录原因。
 */
import type { PresetMode, PresetReason, PresetStatusSnapshot, PresetStrategy } from '../../app/ports.js'

/** pstack 自带 persona 预设（general 为无前缀直通，不参与原生映射）。 */
export const PERSONA_PRESETS = ['poteto-agent', 'comment-sicko', 'pstack-readonly'] as const

export interface ProviderPresetView {
  name: string | null
  supportsAgentPreset: boolean
  inheritsParentContext: boolean
}

export interface PresetDecision {
  mode: PresetMode
  reason: PresetReason
}

function baseReason(provider: ProviderPresetView, hostIds: ReadonlySet<string>): PresetReason | undefined {
  if (provider.name === null) return 'provider-unavailable'
  if (!provider.supportsAgentPreset) return 'provider-lacks-agentPreset'
  if (provider.inheritsParentContext) return 'provider-inherits-parent-context'
  if (hostIds.size === 0) return 'host-preset-registry-empty'
  return undefined
}

/** 计算单次派发的预设模式与原因。 */
export function decideDelegationPreset(preset: string, provider: ProviderPresetView, hostIds: ReadonlySet<string>): PresetDecision {
  if (!preset || preset === 'general') return { mode: 'none', reason: 'general' }
  const blocked = baseReason(provider, hostIds)
  if (blocked) return { mode: 'prompt-fallback', reason: blocked }
  if (!hostIds.has(preset)) return { mode: 'prompt-fallback', reason: 'host-preset-missing' }
  return { mode: 'native', reason: 'native' }
}

/** 从宿主 agentPresets.list() 返回值中提取健康/损坏预设 id。 */
export function collectHostPresets(rows: unknown): { ids: Set<string>; broken: Set<string> } {
  const ids = new Set<string>()
  const broken = new Set<string>()
  if (!Array.isArray(rows)) return { ids, broken }
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const r = row as { id?: unknown; broken?: unknown }
    if (typeof r.id !== 'string' || !r.id) continue
    if (r.broken !== undefined && r.broken !== null && r.broken !== '') {
      broken.add(r.id)
      continue
    }
    ids.add(r.id)
  }
  return { ids, broken }
}

/** 生成 doctor / summary 使用的完整预设通道诊断快照。 */
export function buildPresetStatus(
  provider: ProviderPresetView,
  hostPresetIds: ReadonlySet<string>,
  brokenIds: ReadonlySet<string> = new Set(),
): PresetStatusSnapshot {
  const hostPresets = [...hostPresetIds].sort()
  const brokenHostPresets = [...brokenIds].sort()
  const nativePresets: string[] = []
  const promptFallbackPresets: string[] = []
  for (const preset of PERSONA_PRESETS) {
    const decision = decideDelegationPreset(preset, provider, hostPresetIds)
    if (decision.mode === 'native') nativePresets.push(preset)
    else promptFallbackPresets.push(preset)
  }
  const strategy: PresetStrategy =
    nativePresets.length === PERSONA_PRESETS.length ? 'native' : nativePresets.length === 0 ? 'prompt-fallback' : 'mixed'
  let reason: PresetReason
  if (strategy === 'native') reason = 'native-ready'
  else if (nativePresets.length > 0) reason = 'partial'
  else reason = baseReason(provider, hostPresetIds) ?? 'host-preset-missing'
  return {
    provider: provider.name,
    providerSupportsPreset: provider.supportsAgentPreset,
    inheritsParentContext: provider.inheritsParentContext,
    hostPresets,
    brokenHostPresets,
    nativePresets,
    promptFallbackPresets,
    strategy,
    reason,
  }
}
