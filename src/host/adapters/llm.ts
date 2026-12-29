/** LLM 目录与子代理模型策略适配（CatalogPort 实现；服务在调用时动态获取以支持热更新）。 */
import type { CatalogPort, RawModelDetail, RawModelInfo } from '../../app/ports.js'
import type { HostLlmService, HostSubagentModelSelectionService } from './types.js'
import { getService } from '../exec-utils.js'

export class HostCatalogAdapter implements CatalogPort {
  constructor(private readonly ctx: unknown) {}

  private llm(): HostLlmService | undefined {
    const svc = getService<HostLlmService>(this.ctx, 'llm')
    return svc && typeof svc.listProviders === 'function' ? svc : undefined
  }

  private selection(): HostSubagentModelSelectionService | undefined {
    return getService<HostSubagentModelSelectionService>(this.ctx, 'subagentModelSelection')
  }

  available(): boolean {
    return !!this.llm()
  }

  async policy(): Promise<{
    allowedRoutes?: { provider: string; model: string; effort?: string }[]
    defaultRoute?: { provider: string; model: string }
  }> {
    const sel = this.selection()
    if (!sel) return {}
    const out: {
      allowedRoutes?: { provider: string; model: string; effort?: string }[]
      defaultRoute?: { provider: string; model: string }
    } = {}
    if (typeof sel.allowedRoutes === 'function') {
      // 宿主在启用但列表为空时可能抛 INVALID_MODEL_SELECTION_SETTINGS：不吞错，交由 ModelCatalogService 转 unavailable
      const routes = sel.allowedRoutes()
      if (Array.isArray(routes)) {
        out.allowedRoutes = routes
          .filter((r) => r && typeof r.provider === 'string' && typeof r.model === 'string')
          .map((r) => ({ provider: r.provider, model: r.model, ...(typeof r.effort === 'string' && r.effort ? { effort: r.effort } : {}) }))
      }
    }
    if (typeof sel.defaultRoute === 'function') {
      const d = sel.defaultRoute()
      if (d && typeof d.provider === 'string' && typeof d.model === 'string') out.defaultRoute = { provider: d.provider, model: d.model }
    }
    return out
  }

  async providers(): Promise<{ id: string; name: string }[]> {
    const llm = this.llm()
    if (!llm) throw new Error('llm service unavailable')
    const list = await llm.listProviders()
    return (Array.isArray(list) ? list : [])
      .filter((p) => p && typeof p.id === 'string' && p.id.trim() !== '')
      .map((p) => ({ id: p.id, name: typeof p.name === 'string' && p.name ? p.name : p.id }))
  }

  async models(providerId: string, signal?: AbortSignal): Promise<RawModelInfo[]> {
    const llm = this.llm()
    if (!llm) throw new Error('llm service unavailable')
    const list = await llm.listModels(providerId, signal)
    return (Array.isArray(list) ? list : [])
      .filter((m) => m && typeof m.id === 'string' && m.id.trim() !== '')
      .map((m) => ({
        id: m.id,
        ...(typeof m.name === 'string' ? { name: m.name } : {}),
        ...(typeof m.description === 'string' ? { description: m.description } : {}),
        ...(typeof m.vendor === 'string' && m.vendor ? { vendor: m.vendor } : {}),
      }))
  }

  async detail(providerId: string, modelId: string, signal?: AbortSignal): Promise<RawModelDetail> {
    const llm = this.llm()
    if (!llm) throw new Error('llm service unavailable')
    const info = await llm.resolveModelInfo(providerId, modelId, signal)
    const efforts: string[] = []
    const rawEfforts = info?.reasoning?.efforts
    if (Array.isArray(rawEfforts)) {
      for (const e of rawEfforts) {
        const id = typeof e === 'string' ? e : typeof e?.id === 'string' ? e.id : undefined
        if (id && !efforts.includes(id)) efforts.push(id)
      }
    }
    const defaultEffort =
      typeof info?.reasoning?.defaultEffort === 'string' && info.reasoning.defaultEffort
        ? info.reasoning.defaultEffort
        : efforts.includes('medium')
          ? 'medium'
          : undefined
    const out: RawModelDetail = { efforts }
    if (defaultEffort) out.defaultEffort = defaultEffort
    if (typeof info?.vendor === 'string' && info.vendor) out.vendor = info.vendor
    if (typeof info?.context?.contextWindow === 'number') out.contextWindow = info.context.contextWindow
    return out
  }
}
