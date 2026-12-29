/**
 * RoleService：角色解析编排（目录预热 + 策略 + 预算 + 降级）与配置意图入口。
 * 存储/锁/备份/恢复由 RoleStore 负责（models.json 只由 RoleStore 写，10 §1）。
 */
import { BUDGETS, ROLE_DEFS, ROLE_KEYS, type Budget, type Effort } from '../shared/constants.js'
import { fail, ok, type PstackCode, type Result } from '../shared/errors.js'
import { safeFileStem } from '../shared/util.js'
import type { ModelsDocument, SetupIntent } from '../domain/config/schema.js'
import {
  findRole,
  resolveRole,
  summarizeEffective,
  type CatalogSnapshot,
  type EffectiveRoute,
  type ParentRoute,
  type PolicySnapshot,
  type ResolveContext,
  type RoleEntry,
  type RoleResolution,
} from '../domain/roles/resolve.js'
import type { ModelCatalogService } from './model-catalog.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, Settings } from './ports.js'
import type { ObservabilityService } from './observability.js'
import { RoleStore, type LoadedDoc, type MutationMeta, type MutationOutcome } from './role-store.js'

export type { LoadedDoc, MutationMeta } from './role-store.js'

export interface RoleSnapshotInfo {
  doc: ModelsDocument
  revision: string
  source: LoadedDoc['source']
  readOnly: boolean
  exists: boolean
  migratedFrom?: number
  lastCorruption?: string
  backupAvailable: boolean
  budget: Budget
  updatedAt?: string
  updatedBy?: string
  configuredRoles: string[]
}

export interface ResolveOptions {
  argsRoute?: { provider?: string; model?: string; effort?: string }
  panelIndex?: number
  parent?: ParentRoute
  budgetOverride?: Budget
}

export interface ResolvedRolePick {
  role: string
  def: (typeof ROLE_DEFS)[number]
  resolution: RoleResolution
  picked: EffectiveRoute
  pickedIndex: number
  effectiveSummary: string
  configuredText: string
}

export class RoleService {
  private readonly store: RoleStore

  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      catalog: ModelCatalogService
      observability: ObservabilityService
      logger: LoggerPort
      settings: () => Settings
    },
  ) {
    this.store = new RoleStore({
      files: deps.files,
      clock: deps.clock,
      paths: deps.paths,
      observability: deps.observability,
      logger: deps.logger,
      settings: deps.settings,
    })
  }

  async load(force = false): Promise<LoadedDoc> {
    return this.store.load(force)
  }

  async snapshotInfo(): Promise<RoleSnapshotInfo> {
    const loaded = await this.load()
    return {
      doc: structuredClone(loaded.doc),
      revision: loaded.revision,
      source: loaded.source,
      readOnly: loaded.readOnly,
      exists: loaded.exists,
      ...(loaded.migratedFrom !== undefined ? { migratedFrom: loaded.migratedFrom } : {}),
      ...(loaded.corrupt ? { lastCorruption: loaded.corrupt } : {}),
      backupAvailable: loaded.backupAvailable,
      budget: loaded.doc.budget,
      ...(loaded.doc.updatedAt ? { updatedAt: loaded.doc.updatedAt } : {}),
      ...(loaded.doc.updatedBy ? { updatedBy: loaded.doc.updatedBy } : {}),
      configuredRoles: Object.keys(loaded.doc.roles),
    }
  }

  // ── 解析 ─────────────────────────────────────────────────────────────────

  private async warmSnapshot(snap: CatalogSnapshot, entries: readonly RoleEntry[]): Promise<void> {
    if (!snap.ok) return
    const routes = entries.filter(
      (e): e is { provider: string; model: string; effort?: Effort } =>
        !!e && typeof e === 'object' && typeof e.provider === 'string' && typeof e.model === 'string',
    )
    if (!routes.length) return
    await Promise.all(
      routes.map(async (r) => {
        const model = snap.providers.find((p) => p.id === r.provider)?.models.find((m) => m.id === r.model)
        if (!model || model.effortsKnown !== false) return
        const detail = await this.deps.catalog.resolveDetail(r.provider, r.model)
        if (detail.ok) {
          model.efforts = detail.detail.efforts
          if (detail.detail.defaultEffort) model.defaultEffort = detail.detail.defaultEffort
          if (detail.detail.vendor) model.vendor = detail.detail.vendor
          model.effortsKnown = true
        }
      }),
    )
  }

  /** 使用给定文档解析（供保存前预览）。 */
  async resolveWithDoc(doc: ModelsDocument, roleName: string, opts: ResolveOptions = {}): Promise<Result<ResolvedRolePick>> {
    const def = findRole(roleName)
    if (!def) return fail('PSTACK_ROLE_UNKNOWN', undefined, `"${roleName}"；可选：${ROLE_KEYS.join(' | ')}`)
    const [snap, policy] = await Promise.all([this.deps.catalog.snapshot(), this.deps.catalog.resolvePolicy()])
    const configured = doc.roles[def.key] ?? null
    let argsRoute: { provider: string; model: string; effort?: Effort } | undefined
    let argsExplicit = false
    if (opts.argsRoute !== undefined) {
      const ar = opts.argsRoute
      if (typeof ar.provider !== 'string' || typeof ar.model !== 'string' || !ar.provider.trim() || !ar.model.trim()) {
        return fail('PSTACK_ROUTE_INVALID', undefined, '使用 model 路由时必须同时提供非空的 provider 与 model')
      }
      if (ar.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(ar.effort)) {
        return fail('PSTACK_ROUTE_INVALID', undefined, `未知 effort "${ar.effort}"`)
      }
      argsRoute = { provider: ar.provider.trim(), model: ar.model.trim(), ...(ar.effort ? { effort: ar.effort as Effort } : {}) }
      argsExplicit = true
    }
    const budget = opts.budgetOverride ?? doc.budget
    if (!BUDGETS.includes(budget)) return fail('PSTACK_CFG_INVALID', undefined, 'budget 必须是 large|medium|small')
    const entries: RoleEntry[] = argsRoute ? [argsRoute] : (configured?.entries ?? [])
    await this.warmSnapshot(snap, entries)
    const ctx: ResolveContext = {
      budget,
      catalog: snap,
      policy,
      ...(opts.parent ? { parent: opts.parent } : {}),
      ...(argsRoute ? { argsRoute, argsExplicit } : {}),
    }
    const resolution = resolveRole(def.key, configured, ctx)
    const blocking = resolution.problems.filter(
      (p) => !(p.code === 'PSTACK_CATALOG_UNAVAILABLE' && resolution.degraded && resolution.effective.length > 0),
    )
    if (blocking.length) {
      const p = blocking[0]
      return fail(p.code, p as unknown, p.message)
    }
    if (resolution.degraded && !this.deps.settings().degradeOnCatalogFailure) {
      return fail('PSTACK_CATALOG_UNAVAILABLE', undefined, '目录不可用且配置禁止降级（degradeOnCatalogFailure=false）')
    }
    if (!resolution.effective.length) resolution.effective = [{ kind: 'inherit' }]
    const effectiveList = opts.argsRoute ? [resolution.effective[0]] : [...resolution.effective]
    const pickedIndex = def.panel && !argsExplicit ? (opts.panelIndex ?? 0) : 0
    if (!Number.isInteger(pickedIndex) || pickedIndex < 0 || pickedIndex >= effectiveList.length) {
      return fail('PSTACK_ARG_INVALID', { panelSize: effectiveList.length }, `panel_index 必须在 0..${effectiveList.length - 1}`)
    }
    const picked = effectiveList[pickedIndex]
    const allSummaries = effectiveList.map(summarizeEffective)
    const configuredText = !configured
      ? 'inherit-parent'
      : configured.entries
          .map((e) => (typeof e === 'string' ? e : `${e.provider}/${e.model}${e.effort ? ` @${e.effort}` : ''}`))
          .join(' | ')
    return ok({
      role: def.key,
      def,
      resolution: { ...resolution, effective: effectiveList, budget },
      picked,
      pickedIndex,
      effectiveSummary: allSummaries[pickedIndex] ?? 'inherit-parent',
      configuredText,
    })
  }

  async resolve(roleName: string, opts: ResolveOptions = {}): Promise<Result<ResolvedRolePick>> {
    const loaded = await this.load()
    if (loaded.readOnly && !opts.argsRoute && loaded.corrupt) {
      return fail('PSTACK_CFG_VERSION', undefined, loaded.corrupt)
    }
    return this.resolveWithDoc(loaded.doc, roleName, opts)
  }

  /** 解析全部 9 角色（UI 面板 / pstack_roles / doctor）。 */
  async resolveAll(
    opts: {
      budgetOverride?: Budget
      parent?: ParentRoute
      argsRoutes?: Record<string, { provider: string; model: string; effort?: string }>
    } = {},
  ): Promise<{
    budget: Budget
    policyMode: PolicySnapshot['mode']
    defaultRoute?: { provider: string; model: string }
    catalogOk: boolean
    roles: {
      role: string
      id: string
      panel: boolean
      configured: boolean
      configuredText: string
      budget: Budget
      via: string
      degraded: boolean
      effective: string[]
      selectedIndex: number
      problems: { code: string; message: string; hint: string; index?: number; suggestions?: string[] }[]
    }[]
  }> {
    const [loaded, policy, snap] = await Promise.all([this.load(), this.deps.catalog.resolvePolicy(), this.deps.catalog.snapshot()])
    const doc = opts.budgetOverride ? { ...loaded.doc, budget: opts.budgetOverride } : loaded.doc
    const roles = await Promise.all(
      ROLE_DEFS.map(async (def) => {
        const args = opts.argsRoutes?.[def.key] ?? opts.argsRoutes?.[def.id]
        const r = await this.resolveWithDoc(doc, def.key, {
          ...(opts.parent ? { parent: opts.parent } : {}),
          ...(args ? { argsRoute: args } : {}),
        })
        if (!r.ok) {
          const detail = r.details as { index?: number; suggestions?: string[] } | undefined
          return {
            role: def.key,
            id: def.id,
            panel: def.panel,
            configured: !!loaded.doc.roles[def.key],
            configuredText: loaded.doc.roles[def.key] ? JSON.stringify(loaded.doc.roles[def.key].entries) : 'inherit-parent',
            budget: doc.budget,
            via: 'error',
            degraded: false,
            effective: [],
            selectedIndex: 0,
            problems: [
              {
                code: r.code as PstackCode,
                message: r.message,
                hint: r.hint,
                ...(detail?.index !== undefined ? { index: detail.index } : {}),
                ...(detail?.suggestions ? { suggestions: detail.suggestions } : {}),
              },
            ],
          }
        }
        const pick = r.value
        return {
          role: def.key,
          id: def.id,
          panel: def.panel,
          configured: pick.resolution.configured,
          configuredText: pick.configuredText,
          budget: pick.resolution.budget,
          via: pick.resolution.via,
          degraded: pick.resolution.degraded,
          effective: pick.resolution.effective.map(summarizeEffective),
          selectedIndex: pick.pickedIndex,
          problems: pick.resolution.problems.map((p) => ({
            code: p.code,
            message: p.message,
            hint: p.hint,
            ...(p.index !== undefined ? { index: p.index } : {}),
            ...(p.suggestions ? { suggestions: p.suggestions } : {}),
          })),
        }
      }),
    )
    return {
      budget: doc.budget,
      policyMode: policy.mode,
      ...(policy.defaultRoute ? { defaultRoute: policy.defaultRoute } : {}),
      catalogOk: snap.ok,
      roles,
    }
  }

  // ── 变更入口（委托 RoleStore） ─────────────────────────────────────────────

  async mutate(intent: SetupIntent | { action: 'repair' }, meta: MutationMeta): Promise<Result<MutationOutcome>> {
    return this.store.mutate(intent, meta)
  }

  async previewIntent(intent: SetupIntent): Promise<Result<{ doc: ModelsDocument; changed: string[]; drift: string[] }>> {
    return this.store.previewIntent(intent)
  }

  async saveDraft(
    draft: { budget: Budget; roles: Record<string, RoleEntry[]> },
    expectedRevision: string | undefined,
    actor: MutationMeta['actor'],
  ): Promise<Result<MutationOutcome>> {
    return this.store.saveDraft(draft, expectedRevision, actor)
  }

  /** 供 pstack_setup 使用：意图 + 可选 expectedRevision / 预览。 */
  async setup(
    input: { intent: SetupIntent; expectedRevision?: string; preview?: boolean },
    actor: MutationMeta['actor'],
  ): Promise<Result<{ doc: ModelsDocument; revision: string; changed: string[]; note?: string; drift?: string[] }>> {
    if (input.preview) {
      const p = await this.previewIntent(input.intent)
      if (!p.ok) return p
      const loaded = await this.load()
      return ok({ doc: p.value.doc, revision: loaded.revision, changed: p.value.changed, drift: p.value.drift })
    }
    return this.mutate(input.intent, { actor, ...(input.expectedRevision ? { expectedRevision: input.expectedRevision } : {}) })
  }

  invalidateCacheForTest(): void {
    this.store.invalidateCacheForTest()
  }
}

export function safeSessionStem(sid: string): string {
  return safeFileStem(sid)
}
