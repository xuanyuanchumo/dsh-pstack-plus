/**
 * 宿主 agentPresets 注册表探测缓存（ADR-010）：
 * 异步 list() 结果按 TTL 缓存，供同步诊断快照与每次派发决策复用；服务缺失/异常安全降级为空集。
 */
import type { LoggerPort } from '../../app/ports.js'
import { getService } from '../exec-utils.js'
import { collectHostPresets } from './preset-policy.js'

const PRESET_CACHE_TTL_MS = 5000

export class HostPresetCache {
  private ids = new Set<string>()
  private broken = new Set<string>()
  private at = 0
  private inflight: Promise<void> | undefined

  get healthyIds(): ReadonlySet<string> {
    return this.ids
  }

  get brokenIds(): ReadonlySet<string> {
    return this.broken
  }

  async refresh(ctx: unknown, logger: LoggerPort, force = false): Promise<void> {
    const now = Date.now()
    if (!force && this.at > 0 && now - this.at < PRESET_CACHE_TTL_MS) return
    if (this.inflight) return this.inflight
    const registry = getService<{ list?: () => unknown }>(ctx, 'agentPresets')
    if (!registry || typeof registry.list !== 'function') {
      this.at = now
      this.ids = new Set<string>()
      this.broken = new Set<string>()
      return
    }
    this.inflight = Promise.resolve()
      .then(() => registry.list!())
      .then((rows) => {
        const { ids, broken } = collectHostPresets(rows)
        this.ids = ids
        this.broken = broken
        this.at = Date.now()
      })
      .catch((e: unknown) => {
        this.at = Date.now()
        logger.warn('preset.registry_probe_failed', { error: e instanceof Error ? e.message : String(e) })
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }
}
