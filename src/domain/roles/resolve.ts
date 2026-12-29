/**
 * 角色解析纯逻辑（09 §3/§4）：evalEntry / resolveRole / resolveAll / selectCrossJudge。
 * 不触发 IO；目录、策略、父路由均以快照注入。
 */
import { ROLE_DEFS, CROSS_JUDGE_KEY, type Budget, type Effort, type RoleDef } from '../../shared/constants.js'
import { problem, type PstackCode, type PstackProblem } from '../../shared/errors.js'
import { checkEffort } from './budget.js'

export interface RouteRef {
  provider: string
  model: string
  effort?: Effort
}
export type RoleEntry = 'inherit-parent' | 'auto' | RouteRef
export type RoleValue = { entries: RoleEntry[] }

export interface CatalogModel {
  provider: string
  id: string
  name?: string
  efforts: string[]
  defaultEffort?: string
  vendor?: string
  /** false 表示 detail 尚未成功拉取（efforts 不代表真实能力） */
  effortsKnown?: boolean
}

export interface CatalogProvider {
  id: string
  name: string
  status: 'ok' | 'error'
  error?: string
  models: CatalogModel[]
}

export interface CatalogSnapshot {
  providers: CatalogProvider[]
  fetchedAt: number
  errors: { provider: string; message: string }[]
  /** false 表示目录整体不可用（LLM 服务不可用或所有 provider 均失败） */
  ok: boolean
}

export interface PolicySnapshot {
  available: boolean
  /** unrestricted：未启用白名单；allowlist：仅允许列表；unavailable：策略读取失败（硬失败） */
  mode: 'unrestricted' | 'allowlist' | 'unavailable'
  allowedRoutes?: { provider: string; model: string; effort?: string }[]
  defaultRoute?: { provider: string; model: string }
  error?: string
}

export interface ParentRoute {
  provider?: string
  model?: string
  effort?: string
  vendor?: string
}

export interface RoleProblem extends PstackProblem {
  index?: number
  suggestions?: string[]
}

export type EffectiveRoute =
  | { kind: 'inherit'; hostDefault?: { provider: string; model: string } }
  | { kind: 'route'; provider: string; model: string; effort?: Effort; vendor?: string; baseEffort?: Effort }

export interface RoleResolution {
  role: string
  configured: boolean
  requested: RoleValue | null
  effective: EffectiveRoute[]
  via: 'args' | 'file' | 'inherit' | 'fallback'
  degraded: boolean
  problems: RoleProblem[]
  budget: Budget
}

export interface ResolveContext {
  budget: Budget
  catalog: CatalogSnapshot
  policy: PolicySnapshot
  parent?: ParentRoute
  /** 来自调用参数的最高优先级显式路由（已由适配层归一化） */
  argsRoute?: RouteRef
  /** true 时调用参数显式指定：目录不可用也必须硬失败，不能回退 inherit */
  argsExplicit?: boolean
}

const ROLE_LOOKUP = new Map<string, RoleDef>()
for (const def of ROLE_DEFS) {
  ROLE_LOOKUP.set(def.key.toLowerCase(), def)
  ROLE_LOOKUP.set(def.id.toLowerCase(), def)
  for (const a of def.aliases) ROLE_LOOKUP.set(a.toLowerCase(), def)
}

/** 规范化角色名：大小写/空格/逗号差异；未知返回 null。 */
export function findRole(name: string): RoleDef | null {
  if (typeof name !== 'string') return null
  const k = name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
  return ROLE_LOOKUP.get(k) ?? ROLE_LOOKUP.get(k.replace(/, /g, ' ')) ?? null
}

export function inferVendor(provider: string, model?: string): string | undefined {
  const raw = `${provider} ${model ?? ''}`.toLowerCase()
  if (/anthropic|claude/.test(raw)) return 'anthropic'
  if (/openai|gpt|o[134](?:-|$)/.test(raw)) return 'openai'
  if (/google|gemini/.test(raw)) return 'google'
  if (/deepseek/.test(raw)) return 'deepseek'
  if (/xai|grok/.test(raw)) return 'xai'
  if (/qwen|alibaba|dashscope/.test(raw)) return 'qwen'
  if (/moonshot|kimi/.test(raw)) return 'moonshot'
  if (/zhipu|glm/.test(raw)) return 'zhipu'
  return undefined
}

export function isRouteRef(v: unknown): v is RouteRef {
  return !!v && typeof v === 'object' && typeof (v as RouteRef).provider === 'string' && typeof (v as RouteRef).model === 'string'
}

function routeInvalid(index?: number, extra?: string): RoleProblem {
  return { ...problem('PSTACK_ROUTE_INVALID', extra), ...(index === undefined ? {} : { index }) }
}

function suggestionsFor(catalog: CatalogSnapshot, provider?: string, model?: string): string[] {
  const out: string[] = []
  for (const p of catalog.providers) {
    if (p.status !== 'ok') continue
    if (provider && p.id !== provider) continue
    for (const m of p.models.slice(0, 5)) out.push(`${p.id}/${m.id}${m.efforts.length ? ` (efforts: ${m.efforts.join('|')})` : ''}`)
    if (out.length >= 5) break
  }
  if (!out.length && model) out.push(`inherit-parent`)
  return out.slice(0, 5)
}

function policyAllows(route: { provider: string; model: string; effort?: string }, policy: PolicySnapshot): boolean {
  if (policy.mode === 'unrestricted') return true
  if (policy.mode === 'unavailable') return false
  const allow = policy.allowedRoutes ?? []
  return allow.some(
    (a) => a.provider === route.provider && a.model === route.model && (a.effort === undefined || a.effort === route.effort),
  )
}

interface EntryResult {
  route?: EffectiveRoute
  problem?: RoleProblem
  catalogTransient?: boolean
}

function evalExplicit(entry: RouteRef, ctx: ResolveContext, index: number, fromArgs: boolean): EntryResult {
  const pcode = (code: PstackCode, extra?: string, suggestions?: string[]): EntryResult => ({
    problem: { ...problem(code, extra), index, ...(suggestions ? { suggestions } : {}) },
  })
  if (entry.provider.trim() === '' || entry.model.trim() === '' || entry.provider.includes('/') || entry.model.includes('://')) {
    return pcode('PSTACK_ROUTE_INVALID', 'provider/model 必须分开填写', ['provider 与 model 各填一个合法 id'])
  }
  if (entry.effort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(entry.effort)) {
    return pcode('PSTACK_ROUTE_INVALID', `未知 effort "${String(entry.effort)}"`, ['low | medium | high | xhigh'])
  }
  // 策略不可用：任何情况下都硬失败（fail-closed，策略判定先于目录）
  if (ctx.policy.mode === 'unavailable') {
    return pcode('PSTACK_MODEL_POLICY_DENIED', `宿主策略不可用（${ctx.policy.error ?? '读取失败'}）`, [
      '在宿主设置中检查 subagentModelSelection',
    ])
  }
  // 目录不可用时无法计算预算移位后的 effort，保守按原始路由做策略预检
  if (!ctx.catalog.ok) {
    if (entry.effort !== undefined && !policyAllows({ provider: entry.provider, model: entry.model, effort: entry.effort }, ctx.policy)) {
      return pcode('PSTACK_MODEL_POLICY_DENIED', `${entry.provider}/${entry.model} 不在宿主允许路由中`, [
        '在宿主设置中开放该模型；或改为 inherit-parent',
      ])
    }
    return { catalogTransient: true, problem: { ...problem('PSTACK_CATALOG_UNAVAILABLE'), index } }
  }
  const provider = ctx.catalog.providers.find((p) => p.id === entry.provider)
  if (!provider || provider.status !== 'ok') {
    const transient = !provider || provider.status === 'error'
    return {
      ...(transient && fromArgs ? { catalogTransient: false } : {}),
      problem: {
        ...problem('PSTACK_ROUTE_NOT_FOUND', `provider "${entry.provider}" 不存在或不可用`),
        index,
        suggestions: suggestionsFor(ctx.catalog),
      },
    }
  }
  const model = provider.models.find((m) => m.id === entry.model)
  if (!model) {
    return {
      problem: {
        ...problem('PSTACK_ROUTE_NOT_FOUND', `provider "${entry.provider}" 下没有模型 "${entry.model}"`),
        index,
        suggestions: suggestionsFor(ctx.catalog, entry.provider),
      },
    }
  }
  if (entry.effort !== undefined && model.effortsKnown === false) {
    return { catalogTransient: true, problem: { ...problem('PSTACK_CATALOG_UNAVAILABLE', '该模型的 efforts 信息尚未加载'), index } }
  }
  const check = checkEffort(entry.effort, ctx.budget, model.efforts)
  if (!check.ok) {
    const why =
      check.reason === 'NO_EFFORT_SUPPORT'
        ? '该模型不支持 reasoning effort，请省略 effort'
        : `当前预算 ${ctx.budget} 下需要 "${String(check.effort ?? '')}" 但可用集合为 [${model.efforts.join(', ')}]`
    return pcode(
      'PSTACK_EFFORT_UNSUPPORTED',
      why,
      check.available.length ? [`可用 efforts：${check.available.join(' | ')}`, '或省略 effort'] : ['省略 effort'],
    )
  }
  // 最终策略核验：宿主实际看到的是预算移位后的路由（含 effort），allowlist 带 effort 约束时按 effective 判定
  const effectiveEffort = entry.effort === undefined ? undefined : check.effort
  if (
    effectiveEffort !== undefined &&
    !policyAllows({ provider: entry.provider, model: entry.model, effort: effectiveEffort }, ctx.policy)
  ) {
    return pcode('PSTACK_MODEL_POLICY_DENIED', `预算变换后的 effort "${effectiveEffort}" 不在宿主允许路由中`, ['调整预算或宿主允许路由'])
  }
  const route: EffectiveRoute = {
    kind: 'route',
    provider: entry.provider,
    model: entry.model,
    ...(check.effort === undefined ? {} : { effort: check.effort }),
    vendor: model.vendor ?? inferVendor(entry.provider, entry.model),
    ...(entry.effort === undefined ? {} : { baseEffort: entry.effort }),
  }
  return { route }
}

export function isPanelRole(roleKey: string): boolean {
  return ROLE_DEFS.find((r) => r.key === roleKey)?.panel === true
}

export function isCrossJudgeRole(roleKey: string): boolean {
  return roleKey === CROSS_JUDGE_KEY
}

/**
 * 解析单个角色。
 * 面板角色：保留长度语义，逐项求值，任一项失败整行 invalid；普通角色只取首项。
 * cross-judge：逐项求值后由 selectCrossJudge 选出 1 名（结果为空时 judge:null 不报错）。
 */
export function resolveRole(roleKey: string, configured: RoleValue | null, ctx: ResolveContext): RoleResolution {
  const budget = ctx.budget
  const base: RoleResolution = {
    role: roleKey,
    configured: configured !== null,
    requested: configured,
    effective: [],
    via: 'inherit',
    degraded: false,
    problems: [],
    budget,
  }
  const panel = isPanelRole(roleKey)
  const entries: RoleEntry[] =
    ctx.argsExplicit && ctx.argsRoute ? [ctx.argsRoute] : configured?.entries?.length ? configured.entries : ['inherit-parent']

  if (!panel && entries.length > 1 && !(ctx.argsExplicit && ctx.argsRoute)) {
    base.problems.push({ ...problem('PSTACK_CFG_INVALID', `单值角色 "${roleKey}" 只能有 1 项`), index: 0 })
  }
  const useEntries = panel ? entries : entries.slice(0, 1)
  const effective: EffectiveRoute[] = []
  let degraded = false
  let via: RoleResolution['via'] = ctx.argsExplicit && ctx.argsRoute ? 'args' : configured ? 'file' : 'inherit'

  for (let i = 0; i < useEntries.length; i++) {
    const entry = useEntries[i]
    if (entry === 'inherit-parent' || entry === 'auto') {
      effective.push({ kind: 'inherit', ...(ctx.policy.defaultRoute ? { hostDefault: ctx.policy.defaultRoute } : {}) })
      if (via === 'args') via = 'inherit'
      continue
    }
    if (!isRouteRef(entry)) {
      base.problems.push(routeInvalid(i, '应为 inherit-parent | auto | {provider, model, effort?}'))
      continue
    }
    const result = evalExplicit(entry, ctx, i, !!ctx.argsExplicit)
    if (result.route) {
      effective.push(result.route)
      if (via === 'inherit') via = configured ? 'file' : 'args'
      continue
    }
    const problem = result.problem!
    // 瞬态目录失败且非显式调用参数：回退 inherit 一次并标 degraded（策略拒绝永不回退）
    if (problem.code === 'PSTACK_CATALOG_UNAVAILABLE' && !ctx.argsExplicit) {
      effective.push({ kind: 'inherit', ...(ctx.policy.defaultRoute ? { hostDefault: ctx.policy.defaultRoute } : {}) })
      base.problems.push({ ...problem, hint: `${problem.hint}；已临时回退 inherit-parent（degraded）` })
      degraded = true
      via = 'fallback'
      continue
    }
    base.problems.push(problem)
  }

  base.effective = effective
  base.degraded = degraded
  base.via = base.problems.some((p) => p.code !== 'PSTACK_CATALOG_UNAVAILABLE') ? 'file' : via
  if (!effective.length && !base.problems.length) {
    base.effective = [{ kind: 'inherit' }]
    base.via = 'inherit'
  }
  if (roleKey === CROSS_JUDGE_KEY && !base.problems.length) {
    const judge = selectCrossJudge(effective, ctx.parent?.vendor ?? inferVendor(ctx.parent?.provider ?? '', ctx.parent?.model))
    base.effective = judge.judge ? [judge.judge] : []
    base.degraded = degraded || judge.degraded
  }
  return base
}

export interface CrossJudgeResult {
  judge: EffectiveRoute | null
  degraded: boolean
  reason?: 'NO_OTHER_VENDOR'
}

/**
 * 交叉审判：只选显式路由且 vendor 必须可证明不同于父会话。
 * 未知 vendor（候选或父）按保守规则跳过；顺序即优先级。
 */
export function selectCrossJudge(candidates: readonly EffectiveRoute[], parentVendor: string | undefined): CrossJudgeResult {
  for (const c of candidates) {
    if (c.kind !== 'route') continue
    if (!parentVendor || !c.vendor) continue
    if (c.vendor === parentVendor) continue
    return { judge: c, degraded: false }
  }
  return { judge: null, degraded: true, reason: 'NO_OTHER_VENDOR' }
}

export function summarizeEffective(route: EffectiveRoute): string {
  if (route.kind === 'inherit')
    return route.hostDefault ? `inherit-parent (host default ${route.hostDefault.provider}/${route.hostDefault.model})` : 'inherit-parent'
  return `${route.provider}/${route.model}${route.effort ? ` @${route.effort}` : ''}`
}
