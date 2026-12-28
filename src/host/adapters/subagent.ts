/**
 * 宿主 SubagentPort 适配：startActivation / capacityOf / interrupt。
 * - provider 动态探测（优先 spawn，其次 fork）；capabilities 决定 agentOptions / maxDepth 是否透传
 * - pstack 预设统一经受控 persona 前缀注入（不传宿主 agentPreset id，避免未知预置拒绝）
 * - 宿主结果 ContentBlock[] 收敛为有界文本/结构化输出，避免撑爆父会话上下文
 */
import { randomBytes } from 'node:crypto'
import type { CapacityInfo, LoggerPort, PromptPort, SpawnHandle, SpawnRequest, SpawnResult, SubagentPort } from '../../app/ports.js'
import { redactText, truncateBytes } from '../../shared/util.js'
import { getService, isRec } from '../exec-utils.js'
import type { HostSubagentService } from './types.js'
import { applyPresetPrefix } from './prompt.js'

// 0.3.0-rc.5：spawn 为全新子代理（不继承父对话、支持 agentOptions/depthLimit），最贴合 pstack 独立 worker；
// fork 仅在 spawn 缺席时回退。pstack 的角色预设（poteto-agent 等）是 persona 前缀而非宿主 agentPreset id，
// 因此不向宿主传 agentPreset（否则会被宿主按未注册 preset 拒绝），统一经 prompt 前缀注入。
const PROVIDER_CANDIDATES = ['spawn', 'fork', 'local', 'in-process'] as const
const MAX_OUTPUT_TEXT = 16 * 1024
const MAX_SUMMARY = 480

interface Caps { agentOptions: boolean; agentPreset: boolean; outputSchema: boolean; depthLimit: boolean }

function capsOf(provider: Record<string, unknown> | undefined): Caps {
  const c = isRec(provider?.capabilities) ? provider.capabilities : undefined
  return {
    agentOptions: c?.agentOptions === true,
    agentPreset: c?.agentPreset === true,
    outputSchema: c?.outputSchema === true,
    depthLimit: c?.depthLimit === true,
  }
}

function safeChildName(label: string): string | undefined {
  let n = String(label ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  if (!n) return undefined
  if (!/^[a-z]/.test(n)) n = `psp-${n}`.slice(0, 32)
  n = n.replace(/-+$/g, '')
  if (!n || n === 'lead' || n.length > 32) return undefined
  return n
}

function contentToText(output: unknown): { text: string; structured?: unknown } {
  let structured: unknown
  const parts: string[] = []
  if (Array.isArray(output)) {
    for (const block of output) {
      if (!isRec(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block.type === 'json' && block.value !== undefined) parts.push(JSON.stringify(block.value))
      else if (typeof block.text === 'string') parts.push(block.text)
    }
  } else if (typeof output === 'string') parts.push(output)
  else if (output !== undefined && output !== null) structured = output
  const raw = parts.join('\n').trim()
  const bounded = truncateBytes(redactText(raw), MAX_OUTPUT_TEXT).text
  return { text: bounded, ...(structured !== undefined ? { structured } : {}) }
}

function safeStringify(v: unknown): string {
  try { return JSON.stringify(v) ?? '' } catch { return '' }
}

function firstLine(text: string, max = MAX_SUMMARY): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

export class HostSubagentAdapter implements SubagentPort {
  private readonly knownChildren = new Map<string, unknown>()

  constructor(
    private readonly ctx: unknown,
    private readonly promptPort: PromptPort,
    private readonly logger: LoggerPort,
  ) {}

  private svc(): HostSubagentService | undefined {
    const s = getService<HostSubagentService>(this.ctx, 'subagents')
    return s && typeof s.startActivation === 'function' ? s : undefined
  }

  private pickProvider(svc: HostSubagentService): { name: string; provider?: Record<string, unknown> } | null {
    if (typeof svc.getProvider === 'function') {
      for (const name of PROVIDER_CANDIDATES) {
        try {
          const p = svc.getProvider(name)
          if (p) return { name, provider: p }
        } catch { /* 下一候选 */ }
      }
      return null
    }
    // 宿主无 getProvider：按历史约定尝试默认 fork provider 名
    return { name: 'fork' }
  }

  available(): boolean {
    const svc = this.svc()
    if (!svc) return false
    try { return this.pickProvider(svc) !== null } catch { return false }
  }

  capacityOf(parentAgent: unknown): CapacityInfo | undefined {
    const svc = this.svc()
    if (!svc || typeof svc.capacityOf !== 'function') return undefined
    try {
      const c = svc.capacityOf(parentAgent)
      if (!c || typeof c.limit !== 'number') return undefined
      return { limit: c.limit, ...(typeof c.running === 'number' ? { active: c.running } : {}) }
    } catch { return undefined }
  }

  async start(req: SpawnRequest): Promise<SpawnHandle> {
    const svc = this.svc()
    if (!svc) throw Object.assign(new Error('宿主 subagents 服务不可用'), { code: 'UNAVAILABLE' })
    if (!req.parentAgent) throw Object.assign(new Error('缺少活跃父代理（请在真实会话内调用）'), { code: 'UNAUTHORIZED' })
    if (req.signal?.aborted) throw Object.assign(new Error('cancelled before start'), { code: 'CANCELLED' })
    const picked = this.pickProvider(svc)
    if (!picked) throw Object.assign(new Error('宿主没有可用的子代理 provider'), { code: 'UNAVAILABLE' })
    const caps = capsOf(picked.provider)
    // pstack 预设是受控 persona 前缀（宿主 agentPreset id 空间独立，DSH 0.3.0-rc.5 内置仅有 general 等），
    // 无论 provider 是否声明 agentPreset 能力都统一用前缀注入，避免把未知 preset id 传给宿主触发拒绝。
    const persona = await applyPresetPrefix(req.agentPreset, req.prompt, this.promptPort, this.logger)

    const spec: Record<string, unknown> = {
      provider: picked.name,
      label: firstLine(req.label || `psp ${req.agentPreset}`, 80),
      delivery: 'caller',
      prompt: [{ type: 'text', text: persona.prompt }],
      parent: req.parentAgent,
      signal: req.signal ?? new AbortController().signal,
    }
    // 仅 continuable 本地 child 允许显式 name；外部 provider + delivery=caller 传 name 会被宿主拒绝（UNSUPPORTED_CAPABILITY）。
    if (picked.provider?.continuable === true) {
      const childName = safeChildName(req.label)
      if (childName) spec.name = childName
    }
    if (caps.agentOptions && req.agentOptions) {
      const ao: Record<string, unknown> = {}
      if (req.agentOptions.provider) ao.provider = req.agentOptions.provider
      if (req.agentOptions.model) ao.model = req.agentOptions.model
      if (req.agentOptions.reasoningEffort) ao.reasoningEffort = req.agentOptions.reasoningEffort
      if (req.agentOptions.maxTokens !== undefined) ao.maxTokens = req.agentOptions.maxTokens
      if (Object.keys(ao).length) spec.agentOptions = ao
    }
    if (caps.depthLimit && typeof req.maxDepth === 'number') spec.maxDepth = Math.max(0, Math.min(4, Math.floor(req.maxDepth)))

    let activation: Record<string, unknown>
    try {
      activation = await svc.startActivation(spec)
    } catch (e) {
      const err = e as { code?: string; message?: string; name?: string }
      this.logger.warn('subagent.start_failed', { provider: picked.name, code: err?.code, name: err?.name, message: err?.message })
      throw Object.assign(new Error(redactText(err?.message ?? '启动子代理失败')), { code: err?.code ?? err?.name ?? 'SPAWN_FAILED' })
    }
    const childId = typeof activation.childId === 'string' ? activation.childId
      : typeof activation.name === 'string' ? activation.name : undefined
    if (!childId) throw Object.assign(new Error('宿主未返回 childId'), { code: 'SPAWN_FAILED' })
    this.knownChildren.set(childId, req.parentAgent)
    if (persona.fallback) this.logger.warn('preset.prompt_fallback', { preset: req.agentPreset })

    const rawResult = activation.result
    const result: Promise<SpawnResult> = Promise.resolve(rawResult as Promise<Record<string, unknown>>).then((r): SpawnResult => {
      const stopReason = typeof r?.stopReason === 'string' ? r.stopReason : 'completed'
      const { text: outText, structured } = contentToText(r?.output)
      const diag = typeof r?.diagnostic === 'string' ? redactText(r.diagnostic) : isRec(r?.diagnostic) ? redactText(JSON.stringify(r.diagnostic)) : ''
      if (stopReason === 'completed') {
        const structuredOut = r?.structured !== undefined ? r.structured : structured
        const structuredJson = structuredOut !== undefined ? safeStringify(structuredOut) : ''
        const rawPayload = structuredOut !== undefined && !outText ? structuredJson : outText
        const payloadText = truncateBytes(redactText(rawPayload), MAX_OUTPUT_TEXT).text
        // 结构化结果同样受字符上限约束；超限时仅保留截断文本，避免大对象长期滞留父会话。
        const boundedStructured = structuredOut !== undefined && structuredJson.length <= MAX_OUTPUT_TEXT ? structuredOut : undefined
        return {
          ok: true, stopReason,
          ...(payloadText ? { output: payloadText } : {}),
          ...(boundedStructured !== undefined ? { structured: boundedStructured } : {}),
          summary: firstLine(payloadText || diag || '子代理已完成'),
        }
      }
      if (stopReason === 'aborted') {
        return { ok: false, cancelled: true, code: 'PSTACK_DELEGATE_CANCELLED', stopReason, message: '子代理已取消' }
      }
      const message = firstLine(diag || outText || `子代理结束（${stopReason}）`)
      return { ok: false, code: 'PSTACK_DELEGATE_FAILED', stopReason, message }
    }).catch((e: unknown) => {
      const err = e as { code?: string; message?: string; name?: string }
      if (err?.code === 'CANCELLED' || /abort/i.test(err?.name ?? '') || /abort/i.test(err?.message ?? '')) {
        return { ok: false, cancelled: true, code: 'PSTACK_DELEGATE_CANCELLED', stopReason: 'aborted', message: '子代理已取消' }
      }
      return { ok: false, code: 'PSTACK_DELEGATE_FAILED', message: firstLine(redactText(err?.message ?? '子代理执行失败')) }
    })
    // 结果落定后移除 knownChildren 项，避免长会话中 Map 无界增长。
    void result.then(() => { this.knownChildren.delete(childId) }, () => { this.knownChildren.delete(childId) })

    return {
      childId,
      ...(typeof activation.runId === 'string' ? { runId: activation.runId } : {}),
      result,
    }
  }

  async interrupt(childId: string, parentAgent: unknown): Promise<boolean> {
    const svc = this.svc()
    if (!svc || typeof svc.interrupt !== 'function' || !parentAgent) return false
    try {
      svc.interrupt(childId, { kind: 'ancestor', agent: parentAgent })
      this.knownChildren.delete(childId)
      return true
    } catch (e) {
      this.logger.warn('subagent.interrupt_failed', { childId, message: e instanceof Error ? e.message : String(e) })
      return false
    }
  }

  /** 仅供诊断/测试：当前已知子代理数。 */
  knownCount(): number { return this.knownChildren.size }
}

export function randomChildSuffix(): string { return randomBytes(3).toString('hex') }