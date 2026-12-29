/**
 * 面板数据 API（与 HTTP 框架解耦）：输入 {method, path(相对 API_BASE), query, body}，
 * 输出 {status, envelope}。宿主 web 适配器负责回环/同源/限流/头校验与 JSON 写出。
 */
import {
  API_BASE, BUDGETS, PLUGIN_ID, PLUGIN_VERSION, ROLE_DEFS, SESSION_ID_RE, UPSTREAM_META,
  type Budget,
} from '../shared/constants.js'
import { correlationId, fromError, type PstackCode, type Result } from '../shared/errors.js'
import type { RelayEnvelope } from './ports.js'
import type { RoleEntry } from '../domain/roles/resolve.js'
import { isRecord } from '../shared/util.js'
import { formatFailure } from '../shared/errors.js'
import type { RoleService } from './role-service.js'
import type { ModelCatalogService } from './model-catalog.js'
import type { SkillCatalog } from './skill-catalog.js'
import type { WorkflowService } from './workflow-service.js'
import type { ScriptService } from './script-service.js'
import type { DoctorService } from './doctor-service.js'
export interface ApiRequest {
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}
export interface ApiResponse {
  status: number
  envelope: RelayEnvelope
  headers?: Record<string, string>
}
export interface ApiDeps {
  roles: RoleService
  catalog: ModelCatalogService
  skills: SkillCatalog
  workflow: WorkflowService
  scripts: ScriptService
  doctor: DoctorService
  observability: {
    snapshot(): unknown
    recentLogs(limit?: number): unknown[]
    recentErrors(limit?: number): unknown[]
    countersSnapshot(): Record<string, number>
    recordError(code: string, correlationId: string, message: string, context?: string): unknown
    flush(): Promise<void>
  }
  settings: () => {
    skillsEnabled: boolean; skillsRank: number; rolesEnabled: boolean
    delegate: { enabled: boolean; maxActivePerParent: number; maxDepth: number; defaultAgentPreset: string }
    workflow: {
      enabled: boolean; defaultMode: 'off' | 'on'; restrictNativeTools: boolean
      maxRemindersPerSession: number; firstTurns: number; firstUsagePercent: number; intervalTurns: number
    }
    scripts: { enabled: boolean; timeoutMs: number; allow?: string[] | null; cwdRoots?: string[] }
    uiEnabled: boolean; logLevel: string; degradeOnCatalogFailure: boolean
  }
  host: {
    version: string; nodeVersion: string; presetsRegistered: string[]; storage: string
    mode: 'ok' | 'readonly'; reason?: string; capabilities?: Record<string, boolean>; toolRestriction?: unknown
  }
  pluginRoot: string
}
const STATUS_BY_CODE: Partial<Record<PstackCode, number>> = {
  PSTACK_CFG_CONFLICT: 409, PSTACK_CFG_LOCKED: 409, PSTACK_CFG_VERSION: 409,
  PSTACK_HOST_UNSUPPORTED: 501, PSTACK_HOST_CAPABILITY_MISSING: 501, PSTACK_MODE_UNAVAILABLE: 409,
  PSTACK_CATALOG_UNAVAILABLE: 503, PSTACK_CFG_IO: 503, PSTACK_STATE_IO: 503, PSTACK_INTERNAL: 500,
  PSTACK_SKILL_INVALID: 500, PSTACK_SKILL_DRIFT: 500, PSTACK_DELEGATE_SPAWN_FAILED: 502,
}

const okEnv = <T>(data: T, revision?: string, status = 200): ApiResponse => ({
  status, envelope: { ok: true, data, ...(revision ? { revision } : {}) },
})
const failEnv = (code: PstackCode, message: string, hint: string, corr: string, details?: unknown): ApiResponse => {
  const status = STATUS_BY_CODE[code] ?? 400
  return { status, envelope: { ok: false, error: { code, message, hint, correlationId: corr, ...(details !== undefined ? { details } : {}) } } }
}
const failFromResult = <T,>(r: Extract<Result<T>, { ok: false }>): ApiResponse => {
  const corr = r.correlationId ?? correlationId()
  return failEnv(r.code, r.message, r.hint, corr, r.details)
}
const REVISION_RE = /^[0-9a-f]{8,64}$/
function parseExpectedRevision(v: unknown): { ok: true; value?: string } | { ok: false } {
  if (v === undefined || v === null) return { ok: true }
  if (typeof v !== 'string' || !REVISION_RE.test(v)) return { ok: false }
  return { ok: true, value: v }
}

function toBudget(v: unknown): Budget | null {
  return typeof v === 'string' && (BUDGETS as readonly string[]).includes(v) ? (v as Budget) : null
}

function sanitizeRoleDraftRoles(v: unknown): { ok: true; roles: Record<string, RoleEntry[]> } | { ok: false; message: string } {
  if (!isRecord(v)) return { ok: false, message: 'roles 必须是对象' }
  const out: Record<string, RoleEntry[]> = {}
  for (const [k, val] of Object.entries(v)) {
    if (!Array.isArray(val)) return { ok: false, message: `roles.${k} 必须是数组` }
    out[k] = val as RoleEntry[]
  }
  return { ok: true, roles: out }
}

export class PstackApi {
  constructor(private readonly deps: ApiDeps) {}

  private async rolesPayload(sessionId?: string, budgetOverride?: Budget, argsRoutes?: Record<string, { provider: string; model: string; effort?: string }>): Promise<Record<string, unknown>> {
    const [info, all, policy] = await Promise.all([
      this.deps.roles.snapshotInfo(),
      this.deps.roles.resolveAll({ ...(budgetOverride ? { budgetOverride } : {}), ...(argsRoutes ? { argsRoutes } : {}) }),
      this.deps.catalog.resolvePolicy(),
    ])
    return {
      revision: info.revision, doc: info.doc, readOnly: info.readOnly, source: info.source, exists: info.exists,
      backupAvailable: info.backupAvailable, ...(info.migratedFrom !== undefined ? { migratedFrom: info.migratedFrom } : {}),
      ...(info.lastCorruption ? { lastCorruption: info.lastCorruption } : {}),
      ...(info.updatedAt ? { updatedAt: info.updatedAt } : {}), ...(info.updatedBy ? { updatedBy: info.updatedBy } : {}),
      resolved: all, policyMode: policy.mode, ...(policy.defaultRoute ? { defaultRoute: policy.defaultRoute } : {}),
      schema: { roleDefs: ROLE_DEFS, budgets: BUDGETS, panelMax: 5, singleMax: 1 },
      ...(sessionId ? { sessionId } : {}),
    }
  }

  async handle(req: ApiRequest): Promise<ApiResponse> {
    const method = String(req.method ?? 'GET').toUpperCase()
    const path = '/' + String(req.path ?? '/').replace(/^\/+/, '').split('?')[0].replace(/\/+$/, '')
    const query = req.query ?? {}
    const body = req.body
    try {
      // ── GET 只读接口 ──
      if (method === 'GET') {
        if (path === '' || path === '/summary') return okEnv(await this.summary())
        if (path === '/roles') {
          if (query.budget !== undefined && toBudget(query.budget) === null) {
            return failEnv('PSTACK_ARG_INVALID', 'budget 必须是 large|medium|small', '修正 budget 查询参数', correlationId())
          }
          const b = toBudget(query.budget) ?? undefined
          return okEnv(await this.rolesPayload(query.session_id, b))
        }
        if (path === '/catalog') return okEnv(await this.deps.catalog.listRoutes(query.refresh === '1' || query.refresh === 'true'))
        if (path === '/skills') return okEnv({ ...this.deps.skills.listForUi(), enabled: this.deps.settings().skillsEnabled })
        if (path.startsWith('/skills/')) {
          let name: string
          try { name = decodeURIComponent(path.slice('/skills/'.length)) }
          catch { return failEnv('PSTACK_ARG_INVALID', '技能名称编码非法', '使用 UTF-8 URL 编码的技能名', correlationId()) }
          const d = await this.deps.skills.detailForUi(name)
          if (!d) return failEnv('PSTACK_SKILL_NOT_FOUND', `找不到技能 "${name}"`, '在技能目录中刷新后重试', correlationId())
          return okEnv(d)
        }
        if (path === '/doctor') return okEnv(await this.deps.doctor.run())
        if (path === '/metrics') {
          await this.deps.observability.flush()
          return okEnv({
            metrics: this.deps.observability.snapshot(),
            logs: this.deps.observability.recentLogs(80),
            errors: this.deps.observability.recentErrors(20),
            jobs: this.deps.scripts.listJobs(20),
            scripts: this.deps.scripts.describe(),
          })
        }
        if (path === '/workflow') {
          const sid = query.session_id
          if (!sid || !SESSION_ID_RE.test(sid)) return failEnv('PSTACK_ARG_INVALID', '缺少或非法 session_id', '从会话打开面板或输入 1–64 位会话 ID', correlationId())
          return okEnv(await this.deps.workflow.status(sid))
        }
        if (path === '/settings') return okEnv({ ...this.deps.settings(), apiBase: API_BASE, pluginId: PLUGIN_ID, version: PLUGIN_VERSION })
        return failEnv('PSTACK_ARG_INVALID', `未知接口 GET ${path}`, '查看插件文档中的 API 列表', correlationId())
      }

      // ── 变更接口：POST/PUT ──
      if (method === 'POST' || method === 'PUT') {
        if (path === '/roles' && method === 'PUT') {
          if (!isRecord(body)) return failEnv('PSTACK_ARG_INVALID', '请求体必须是 JSON 对象', '提交 {expectedRevision, budget, roles}', correlationId())
          const budget = toBudget(body.budget)
          if (!budget) return failEnv('PSTACK_ARG_INVALID', 'budget 必须是 large|medium|small', '修正预算字段', correlationId())
          const draft = sanitizeRoleDraftRoles(body.roles)
          if (!draft.ok) return failEnv('PSTACK_ARG_INVALID', draft.message, 'roles 是角色名→entries 数组的映射', correlationId())
          const expected = parseExpectedRevision(body.expectedRevision)
          if (!expected.ok) return failEnv('PSTACK_ARG_INVALID', 'expectedRevision 格式非法', '使用服务端返回的 8–64 位十六进制 revision，或省略', correlationId())
          const saved = await this.deps.roles.saveDraft({ budget, roles: draft.roles }, expected.value, 'ui')
          if (!saved.ok) return failFromResult(saved)
          if (saved.value.changed.length === 0) return okEnv({ ...(await this.rolesPayload()), note: saved.value.note ?? '没有变化' }, saved.value.revision)
          return okEnv(await this.rolesPayload(), saved.value.revision)
        }
        if (path === '/roles/reset' && method === 'POST') {
          if (!isRecord(body)) return failEnv('PSTACK_ARG_INVALID', '请求体必须是 JSON 对象', '提交 {role?}', correlationId())
          if (body.role !== undefined && body.role !== null && typeof body.role !== 'string') return failEnv('PSTACK_ARG_INVALID', 'role 必须是字符串', '省略或传入规范角色名', correlationId())
          const role = typeof body.role === 'string' && body.role !== '' ? body.role : undefined
          const expected = parseExpectedRevision(body.expectedRevision)
          if (!expected.ok) return failEnv('PSTACK_ARG_INVALID', 'expectedRevision 格式非法', '使用服务端返回的 8–64 位十六进制 revision，或省略', correlationId())
          const res = await this.deps.roles.mutate({ action: 'reset', ...(role ? { role } : {}) }, { actor: 'ui', ...(expected.value ? { expectedRevision: expected.value } : {}) })
          if (!res.ok) return failFromResult(res)
          return okEnv(await this.rolesPayload(), res.value.revision)
        }
        if (path === '/roles/budget' && method === 'POST') {
          if (!isRecord(body)) return failEnv('PSTACK_ARG_INVALID', '请求体必须是 JSON 对象', '提交 {budget, expectedRevision}', correlationId())
          const budget = toBudget(body.budget)
          if (!budget) return failEnv('PSTACK_ARG_INVALID', 'budget 必须是 large|medium|small', '修正预算字段', correlationId())
          const expected = parseExpectedRevision(body.expectedRevision)
          if (!expected.ok) return failEnv('PSTACK_ARG_INVALID', 'expectedRevision 格式非法', '使用服务端返回的 8–64 位十六进制 revision，或省略', correlationId())
          const res = await this.deps.roles.mutate({ action: 'set_budget', budget }, { actor: 'ui', ...(expected.value ? { expectedRevision: expected.value } : {}) })
          if (!res.ok) return failFromResult(res)
          return okEnv(await this.rolesPayload(), res.value.revision)
        }
        if (path === '/mode' && method === 'POST') {
          if (!isRecord(body)) return failEnv('PSTACK_ARG_INVALID', '请求体必须是 JSON 对象', '提交 {sessionId, mode=on|off|compact}', correlationId())
          const sid = typeof body.sessionId === 'string' ? body.sessionId : ''
          if (!SESSION_ID_RE.test(sid)) return failEnv('PSTACK_ARG_INVALID', 'sessionId 非法', '1–64 位字母数字/_/-', correlationId())
          const mode = typeof body.mode === 'string' ? body.mode : ''
          if (mode === 'compact') {
            const r = await this.deps.workflow.resetForCompact(sid)
            if (!r.ok) return failFromResult(r)
            return okEnv({ sessionId: sid, state: r.value })
          }
          if (mode !== 'on' && mode !== 'off') return failEnv('PSTACK_ARG_INVALID', 'mode 必须是 on|off|compact', '修正 mode', correlationId())
          const r = await this.deps.workflow.setMode(sid, mode, 'ui')
          if (!r.ok) return failFromResult(r)
          return okEnv({ sessionId: sid, mode: r.value.mode, state: r.value.state })
        }
        if (path === '/doctor/repair' && method === 'POST') {
          const res = await this.deps.roles.mutate({ action: 'repair' }, { actor: 'ui' })
          if (!res.ok) return failFromResult(res)
          return okEnv({ ...(await this.rolesPayload()), note: res.value.note ?? '已检查配置' }, res.value.revision)
        }
        if (path === '/maintenance/cleanup' && method === 'POST') {
          const removed = await this.deps.scripts.pruneScratch()
          await this.deps.observability.flush()
          return okEnv({ scratchRemoved: removed, note: '已清理超过 7 天的 scratch 日目录' })
        }
        return failEnv('PSTACK_ARG_INVALID', `未知接口 ${method} ${path}`, '查看插件文档中的 API 列表', correlationId())
      }
      return failEnv('PSTACK_ARG_INVALID', `不支持的 HTTP 方法 ${method}`, '仅支持 GET/POST/PUT', correlationId())
    } catch (e) {
      const corr = correlationId()
      const detail = e instanceof Error ? e.message : String(e)
      this.deps.observability.recordError('PSTACK_INTERNAL', corr, detail, `api ${method} ${path}`)
      const mapped = fromError(e)
      if (mapped.ok) return failEnv('PSTACK_INTERNAL', '内部错误', '复制关联 ID 查看日志', corr)
      return failEnv(mapped.code, mapped.message, mapped.hint, corr)
    }
  }

  private async summary(): Promise<Record<string, unknown>> {
    const [info, policy, snap] = await Promise.all([
      this.deps.roles.snapshotInfo(),
      this.deps.catalog.resolvePolicy(),
      this.deps.catalog.snapshot(),
    ])
    const all = await this.deps.roles.resolveAll({ budgetOverride: info.budget })
    const skillUi = this.deps.skills.listForUi()
    const settings = this.deps.settings()
    const jobs = this.deps.scripts.listJobs(6)
    const counters = this.deps.observability.countersSnapshot()
    const configured = all.roles.filter((r) => r.configured).length
    const problems = all.roles.filter((r) => r.problems.length > 0 && r.via === 'error').length
    const degraded = all.roles.filter((r) => r.degraded).length
    return {
      plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION, upstream: UPSTREAM_META },
      host: this.deps.host,
      mode: { overall: this.deps.host.mode === 'readonly' ? 'readonly' : 'ok', ...(this.deps.host.reason ? { reason: this.deps.host.reason } : {}) },
      settings: {
        skillsEnabled: settings.skillsEnabled, rolesEnabled: settings.rolesEnabled, delegateEnabled: settings.delegate.enabled,
        workflowEnabled: settings.workflow.enabled, defaultMode: settings.workflow.defaultMode, scriptsEnabled: settings.scripts.enabled,
        uiEnabled: settings.uiEnabled,
      },
      workflow: {
        enabled: settings.workflow.enabled, defaultMode: settings.workflow.defaultMode,
        restrictNativeTools: settings.workflow.restrictNativeTools,
        toolRestriction: this.deps.host.toolRestriction ?? null,
        maxRemindersPerSession: settings.workflow.maxRemindersPerSession,
        checkpoint: {
          firstTurns: settings.workflow.firstTurns, firstUsagePercent: settings.workflow.firstUsagePercent,
          intervalTurns: settings.workflow.intervalTurns,
        },
      },
      roles: {
        revision: info.revision, source: info.source, readOnly: info.readOnly, configured, total: ROLE_DEFS.length,
        problemRoles: problems, degradedRoles: degraded, budget: info.budget, backupAvailable: info.backupAvailable,
        ...(info.lastCorruption ? { lastCorruption: info.lastCorruption } : {}),
      },
      catalog: {
        ok: snap.ok, providers: snap.providers.filter((p) => p.status === 'ok').length,
        failedProviders: snap.errors.map((e) => e.provider), models: snap.providers.reduce((n, p) => n + p.models.length, 0),
        policyMode: policy.mode, defaultRoute: policy.defaultRoute ?? null, fetchedAt: snap.fetchedAt,
      },
      skills: {
        enabled: settings.skillsEnabled, total: skillUi.skills.length,
        available: skillUi.skills.filter((s) => s.available).length,
        modelInvocable: skillUi.skills.filter((s) => s.modelInvocable).length,
        compiledHash: skillUi.compiledHash, error: skillUi.error,
      },
      scripts: { enabled: settings.scripts.enabled, recentJobs: jobs, activeJobs: jobs.filter((j) => j.status === 'running').length },
      presets: { registered: this.deps.host.presetsRegistered },
      recentErrors: this.deps.observability.recentErrors(5),
      counters,
    }
  }
}
export function formatApiError(env: RelayEnvelope): string {
  if (env.ok || !env.error) return ''
  return formatFailure(env.error)
}
