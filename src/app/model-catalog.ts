/**
 * 模型目录服务（09 §3.1 / 14 §3）：TTL 快照 + 按需 detail 缓存 + 策略快照。
 * 永不抛异常给调用方：失败以 CatalogSnapshot.ok=false / PolicySnapshot.mode='unavailable' 表达。
 */
import { CATALOG_PROVIDER_TIMEOUT_MS, CATALOG_TTL_MS, CATALOG_TOTAL_TIMEOUT_MS } from '../shared/constants.js'
import { inferVendor, type CatalogModel, type CatalogProvider, type CatalogSnapshot, type PolicySnapshot } from '../domain/roles/resolve.js'
import { withTimeout } from '../shared/util.js'
import type { CatalogPort, ClockPort, LoggerPort, RawModelDetail } from './ports.js'

const MODEL_CAP_PER_PROVIDER = 80
const DETAIL_CACHE_TTL_MS = 60_000
const DETAIL_UNAVAILABLE_MISS_MS = 10_000
const DETAIL_NOT_FOUND_MISS_MS = 30_000

export type RouteDetail = { ok: true; detail: RawModelDetail } | { ok: false; reason: 'NOT_FOUND' | 'UNAVAILABLE'; message: string }

function shapeDetail(raw: RawModelDetail): RawModelDetail {
  return {
    efforts: Array.isArray(raw.efforts) ? [...new Set(raw.efforts.filter((e) => typeof e === 'string'))] : [],
    ...(raw.defaultEffort ? { defaultEffort: raw.defaultEffort } : {}),
    ...(raw.vendor ? { vendor: raw.vendor } : {}),
    ...(raw.contextWindow ? { contextWindow: raw.contextWindow } : {}),
  }
}

export class ModelCatalogService {
  private snapshotCache: { snap: CatalogSnapshot; expiresAt: number } | null = null
  private policyCache: { snap: PolicySnapshot; expiresAt: number } | null = null
  private readonly detailCache = new Map<string, { detail: RawModelDetail; expiresAt: number }>()
  private readonly detailMiss = new Map<string, { reason: 'NOT_FOUND' | 'UNAVAILABLE'; message: string; expiresAt: number }>()
  private readonly detailInflight = new Map<string, Promise<RouteDetail>>()
  private detailEpoch = 0
  private snapshotSeq = 0
  private policySeq = 0
  private inflight: Promise<CatalogSnapshot> | null = null

  constructor(
    private readonly port: CatalogPort,
    private readonly clock: ClockPort,
    private readonly logger: LoggerPort,
    private readonly ttlMs = CATALOG_TTL_MS,
  ) {}

  invalidate(): void {
    this.snapshotCache = null
    this.policyCache = null
    this.inflight = null
    this.detailCache.clear()
    this.detailMiss.clear()
    this.detailInflight.clear()
    this.detailEpoch += 1
    this.snapshotSeq += 1
    this.policySeq += 1
  }

  async resolvePolicy(force = false): Promise<PolicySnapshot> {
    const now = this.clock.now()
    if (!force && this.policyCache && this.policyCache.expiresAt > now) return this.policyCache.snap
    const seq = ++this.policySeq
    let snap: PolicySnapshot
    if (!this.port.available()) {
      snap = { available: false, mode: 'unavailable', error: '宿主服务不可用' }
    } else {
      try {
        const raw = await withTimeout(this.port.policy(), CATALOG_PROVIDER_TIMEOUT_MS, this.clock)
        if (raw.allowedRoutes === undefined) {
          snap = { available: true, mode: 'unrestricted', ...(raw.defaultRoute ? { defaultRoute: raw.defaultRoute } : {}) }
        } else {
          snap = {
            available: true,
            mode: 'allowlist',
            allowedRoutes: raw.allowedRoutes.filter((r) => r && typeof r.provider === 'string' && typeof r.model === 'string'),
            ...(raw.defaultRoute ? { defaultRoute: raw.defaultRoute } : {}),
          }
        }
      } catch (e) {
        snap = { available: false, mode: 'unavailable', error: e instanceof Error ? e.message : String(e) }
      }
    }
    // defaultRoute 变更很少；策略缓存 30s。unavailable 不长时间缓存（10s）便于恢复。
    // 仅最新请求可回填：force/invalidate 之后迟到的旧响应不得覆盖新策略。
    const ttl = snap.mode === 'unavailable' ? 10_000 : this.ttlMs
    if (seq === this.policySeq) this.policyCache = { snap, expiresAt: this.clock.now() + ttl }
    return snap
  }

  /** 有接口的 Promise 去重，避免 pre-step/UI 高频调用打满目录。 */
  async snapshot(force = false): Promise<CatalogSnapshot> {
    const now = this.clock.now()
    if (!force && this.snapshotCache && this.snapshotCache.expiresAt > now) return this.snapshotCache.snap
    if (!force && this.inflight) return this.inflight
    const seq = ++this.snapshotSeq
    const p = this.buildSnapshot().catch((e): CatalogSnapshot => ({
      providers: [],
      fetchedAt: this.clock.now(),
      errors: [{ provider: '*', message: e instanceof Error ? e.message : String(e) }],
      ok: false,
    }))
    this.inflight = p
    try {
      const snap = await p
      // 仅最新请求可回填：invalidate 或后续 force 刷新之后，旧快照不得污染缓存。
      if (seq === this.snapshotSeq) this.snapshotCache = { snap, expiresAt: this.clock.now() + this.ttlMs }
      return snap
    } finally {
      if (this.inflight === p) this.inflight = null
    }
  }

  private async buildSnapshot(): Promise<CatalogSnapshot> {
    const errors: CatalogSnapshot['errors'] = []
    const fetchedAt = this.clock.now()
    if (!this.port.available()) {
      return { providers: [], fetchedAt, errors: [{ provider: 'llm', message: '宿主 llm 服务不可用' }], ok: false }
    }
    let rawProviders: { id: string; name: string }[]
    try {
      rawProviders = await withTimeout(this.port.providers(), CATALOG_PROVIDER_TIMEOUT_MS, this.clock)
    } catch (e) {
      return {
        providers: [],
        fetchedAt,
        errors: [{ provider: '*', message: `listProviders 失败：${e instanceof Error ? e.message : String(e)}` }],
        ok: false,
      }
    }
    const deadline = fetchedAt + CATALOG_TOTAL_TIMEOUT_MS
    const providers: CatalogProvider[] = await Promise.all(
      rawProviders.slice(0, 12).map(async (p): Promise<CatalogProvider> => {
        try {
          const models = await withTimeout(this.port.models(p.id), CATALOG_PROVIDER_TIMEOUT_MS, this.clock)
          const shaped = await Promise.all(
            models.slice(0, MODEL_CAP_PER_PROVIDER).map(async (m): Promise<CatalogModel> => {
              const detail = this.clock.now() < deadline ? await this.fetchDetail(p.id, m.id) : null
              return {
                provider: p.id,
                id: m.id,
                ...(m.name ? { name: m.name } : {}),
                vendor: m.vendor ?? detail?.vendor ?? inferVendor(p.id, m.id),
                efforts: detail?.efforts ?? [],
                ...(detail?.defaultEffort ? { defaultEffort: detail.defaultEffort } : {}),
                effortsKnown: !!detail,
              }
            }),
          )
          return { id: p.id, name: p.name || p.id, status: 'ok', models: shaped }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          errors.push({ provider: p.id, message })
          return { id: p.id, name: p.name || p.id, status: 'error', error: message, models: [] }
        }
      }),
    )
    providers.sort((a, b) => a.id.localeCompare(b.id))
    const okCount = providers.filter((p) => p.status === 'ok').length
    const ok = okCount > 0 || (rawProviders.length === 0 && errors.length === 0)
    if (errors.length) this.logger.warn('catalog.partial_failure', { errors: errors.map((e) => `${e.provider}: ${e.message}`) })
    return { providers, fetchedAt, errors, ok }
  }

  private readMiss(key: string, now: number): RouteDetail | null {
    const miss = this.detailMiss.get(key)
    if (!miss) return null
    if (miss.expiresAt > now) return { ok: false, reason: miss.reason, message: miss.message }
    this.detailMiss.delete(key)
    return null
  }

  private rememberMiss(key: string, reason: 'NOT_FOUND' | 'UNAVAILABLE', message: string, ttlMs: number, epoch: number): void {
    if (epoch !== this.detailEpoch) return
    this.detailMiss.set(key, { reason, message, expiresAt: this.clock.now() + ttlMs })
  }

  /**
   * 统一的 detail 加载：正向缓存 → 负缓存（NOT_FOUND 30s / UNAVAILABLE 10s）→ 在途去重。
   * 负缓存避免同一个不可用/不存在的模型在快照与多次角色解析中重复等待超时。
   */
  private loadDetail(provider: string, model: string, timeoutMs: number): Promise<RouteDetail> {
    const key = `${provider}\u0000${model}`
    const now = this.clock.now()
    const cached = this.detailCache.get(key)
    if (cached && cached.expiresAt > now) return Promise.resolve({ ok: true, detail: cached.detail })
    const missed = this.readMiss(key, now)
    if (missed) return Promise.resolve(missed)
    const running = this.detailInflight.get(key)
    if (running) return running
    const epoch = this.detailEpoch
    const p = (async (): Promise<RouteDetail> => {
      if (!this.port.available()) {
        const r: RouteDetail = { ok: false, reason: 'UNAVAILABLE', message: 'llm 服务不可用' }
        this.rememberMiss(key, r.reason, r.message, DETAIL_UNAVAILABLE_MISS_MS, epoch)
        return r
      }
      try {
        const raw = await withTimeout(this.port.detail(provider, model), timeoutMs, this.clock)
        const detail = shapeDetail(raw)
        if (epoch === this.detailEpoch) {
          this.detailCache.set(key, { detail, expiresAt: this.clock.now() + DETAIL_CACHE_TTL_MS })
          this.detailMiss.delete(key)
        }
        return { ok: true, detail }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        const notFound = /not\s*found|unknown|不存在/i.test(message)
        const r: RouteDetail = notFound ? { ok: false, reason: 'NOT_FOUND', message } : { ok: false, reason: 'UNAVAILABLE', message }
        this.rememberMiss(key, r.reason, r.message, notFound ? DETAIL_NOT_FOUND_MISS_MS : DETAIL_UNAVAILABLE_MISS_MS, epoch)
        return r
      }
    })()
    this.detailInflight.set(key, p)
    const cleanup = (): void => {
      if (this.detailInflight.get(key) === p) this.detailInflight.delete(key)
    }
    void p.then(cleanup, cleanup)
    return p
  }

  private async fetchDetail(provider: string, model: string): Promise<RawModelDetail | null> {
    const r = await this.loadDetail(provider, model, 900)
    return r.ok ? r.detail : null
  }

  /** 解析单个路由的 efforts/vendor（供 resolveRole 的 preflight 使用）。 */
  async resolveDetail(provider: string, model: string): Promise<RouteDetail> {
    return this.loadDetail(provider, model, 1500)
  }

  /** UI / pstack_models：全部路由扁平列表（含是否被宿主策略允许）。 */
  async listRoutes(force = false): Promise<{
    generatedAt: number
    ok: boolean
    degraded: boolean
    policyMode: PolicySnapshot['mode']
    defaultRoute?: { provider: string; model: string }
    routes: {
      provider: string
      providerName: string
      model: string
      name?: string
      vendor?: string
      efforts: string[]
      defaultEffort?: string
      effortsKnown: boolean
      policyAllowed: boolean
      isDefault: boolean
    }[]
    errors: { provider: string; message: string }[]
  }> {
    const [snap, policy] = await Promise.all([this.snapshot(force), this.resolvePolicy(force)])
    const routes: Awaited<ReturnType<ModelCatalogService['listRoutes']>>['routes'] = []
    for (const p of snap.providers) {
      if (p.status !== 'ok') continue
      for (const m of p.models) {
        const policyAllowed =
          policy.mode === 'unrestricted'
            ? true
            : policy.mode === 'unavailable'
              ? false
              : (policy.allowedRoutes ?? []).some((a) => a.provider === p.id && a.model === m.id)
        const isDefault = policy.defaultRoute?.provider === p.id && policy.defaultRoute?.model === m.id
        routes.push({
          provider: p.id,
          providerName: p.name,
          model: m.id,
          ...(m.name ? { name: m.name } : {}),
          ...(m.vendor ? { vendor: m.vendor } : {}),
          efforts: m.efforts,
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
          effortsKnown: m.effortsKnown !== false,
          policyAllowed,
          isDefault,
        })
      }
    }
    return {
      generatedAt: snap.fetchedAt,
      ok: snap.ok,
      degraded: !snap.ok || !policy.available,
      policyMode: policy.mode,
      ...(policy.defaultRoute ? { defaultRoute: policy.defaultRoute } : {}),
      routes,
      errors: snap.errors,
    }
  }
}
