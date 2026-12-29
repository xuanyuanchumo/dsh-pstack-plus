/** 角色/配置/模型目录工具：pstack_setup / pstack_roles / pstack_models。 */
import { BUDGETS, ROLE_DEFS, ROLE_KEYS, type Budget } from '../../shared/constants.js'
import { isRecord } from '../../shared/util.js'
import { summarizeEffective } from '../../domain/roles/resolve.js'
import type { SetupIntent } from '../../domain/config/schema.js'
import type { RoleService } from '../../app/role-service.js'
import type { ModelCatalogService } from '../../app/model-catalog.js'
import { parentRouteOf } from '../exec-utils.js'
import { toolFail, toolFailCode, toolOk, type ToolSpec } from './shared.js'

const BUDGET_ENUM = [...BUDGETS]

function bad(message: string): Record<string, unknown> {
  return toolFailCode('PSTACK_ARG_INVALID', message, '查看工具参数 schema 后修正')
}

function parseBudget(v: unknown): Budget | null {
  return typeof v === 'string' && (BUDGETS as readonly string[]).includes(v) ? (v as Budget) : null
}

function summarizeRoles(all: Awaited<ReturnType<RoleService['resolveAll']>>): string {
  const lines = [
    `预算：${all.budget}；策略：${all.policyMode}；目录：${all.catalogOk ? '可用' : '不可用'}${all.defaultRoute ? `；宿主默认：${all.defaultRoute.provider}/${all.defaultRoute.model}` : ''}`,
  ]
  for (const r of all.roles) {
    const tag = r.panel ? 'panel' : 'single'
    const state =
      r.problems.length && r.via === 'error'
        ? `ERROR(${r.problems[0].code})`
        : r.effective.length
          ? r.effective.map((e, i) => `${i === r.selectedIndex ? '*' : ''}${e}`).join(' | ')
          : '—'
    lines.push(`- ${r.role} [${tag}] 配置：${r.configuredText} ⇒ ${state}${r.degraded ? ' (degraded)' : ''}`)
  }
  return lines.join('\n')
}

export function createRoleTools(deps: { roles: RoleService; catalog: ModelCatalogService }): ToolSpec[] {
  const setup: ToolSpec = {
    name: 'pstack_setup',
    description:
      '配置 pstack 角色路由/预算（写入 $DSH_HOME/pstack-plus/models.json，落盘前经 schema 校验、文件锁与备份）。' +
      'action=set_roles 批量设置角色 entries（值为 ["inherit-parent"|"auto"|{provider,model,effort?}] 数组；' +
      '面板角色 1–5 项、单值角色 1 项）；action=set_budget 设置预算 large|medium|small；' +
      'action=reset 重置全部或单个角色（role 可选）；repair 修复损坏配置；' +
      'preview=true 时只校验并返回漂移不落盘。使用 expected_revision 可做并发冲突检测（冲突返回 PSTACK_CFG_CONFLICT）。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set_roles', 'set_budget', 'reset', 'repair'], description: '操作类型' },
        roles: { type: 'object', description: '角色名→entries 数组的映射（仅 set_roles）', additionalProperties: true },
        budget: { type: 'string', enum: BUDGET_ENUM, description: '预算档位（set_roles 时可同时设置；set_budget 必填）' },
        role: { type: 'string', description: '单个角色规范名（仅 reset）' },
        expected_revision: { type: 'string', description: '期望的当前配置修订号（CAS 并发保护）' },
        preview: { type: 'boolean', description: '只预览校验结果，不写入文件' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args) {
      const action = typeof args.action === 'string' ? args.action : ''
      let intent: SetupIntent | { action: 'repair' }
      if (action === 'repair') {
        intent = { action: 'repair' }
      } else if (action === 'set_budget') {
        const budget = parseBudget(args.budget)
        if (!budget) return bad(`budget 必须是 ${BUDGET_ENUM.join(' | ')}`)
        intent = { action: 'set_budget', budget }
      } else if (action === 'reset') {
        if (args.role !== undefined && args.role !== null && typeof args.role !== 'string') return bad('role 必须是字符串')
        const role = typeof args.role === 'string' && args.role !== '' ? args.role : undefined
        if (role && !ROLE_KEYS.includes(role) && !ROLE_DEFS.some((d) => d.id === role))
          return bad(`未知角色 "${role}"；可选：${ROLE_KEYS.join(' | ')}`)
        intent = { action: 'reset', ...(role ? { role } : {}) }
      } else if (action === 'set_roles') {
        if (!isRecord(args.roles)) return bad('set_roles 需要 roles 对象（角色名→entries 数组）')
        const budget = args.budget === undefined ? undefined : parseBudget(args.budget)
        if (args.budget !== undefined && !budget) return bad(`budget 必须是 ${BUDGET_ENUM.join(' | ')}`)
        const entriesMap: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(args.roles as Record<string, unknown>)) entriesMap[k] = v
        intent = { action: 'set_roles', roles: entriesMap as never, ...(budget ? { budget } : {}) }
      } else {
        return bad('action 必须是 set_roles | set_budget | reset | repair')
      }
      const expectedRevision = typeof args.expected_revision === 'string' && args.expected_revision ? args.expected_revision : undefined
      const preview = args.preview === true
      if (preview && intent.action === 'repair') return bad('repair 不支持 preview')
      const r =
        intent.action === 'repair'
          ? await deps.roles.mutate({ action: 'repair' }, { actor: 'tool' })
          : await deps.roles.setup({ intent, preview, ...(expectedRevision ? { expectedRevision } : {}) }, 'tool')
      if (!r.ok) return toolFail(r)
      const changed = r.value.changed
      const drift = (r.value as { drift?: string[] }).drift ?? []
      const lines = [
        preview ? '预览（未写入）' : changed.length ? '已保存' : '无变化',
        `修订号：${r.value.revision}`,
        `变更：${changed.length ? changed.join(', ') : (r.value.note ?? '无')}`,
      ]
      if (drift.length) lines.push(`预算/漂移：${drift.join('；')}`)
      return toolOk(lines.join('\n'), {
        revision: r.value.revision,
        changed,
        ...(r.value.note ? { note: r.value.note } : {}),
        ...(preview
          ? { preview: true, drift, budget: r.value.doc.budget, updatedAt: r.value.doc.updatedAt }
          : { budget: r.value.doc.budget }),
      })
    },
  }

  const roles: ToolSpec = {
    name: 'pstack_roles',
    description:
      '查看或解析 pstack 的 9 个规范角色：action=list 列出全部角色的配置与生效路由（含预算、策略、目录状态与问题）；' +
      'action=resolve 解析单个角色（role 必填，可传 budget / provider+model+effort / panel_index 覆盖或选择面板条目），' +
      '返回实际生效路由及降级/问题信息。模型路由通过独立字段传入，禁止拼接 "provider/model" 字符串。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'resolve'], description: 'list 查看全部；resolve 解析单个角色' },
        role: { type: 'string', description: '规范角色名（resolve 必填）' },
        panel_index: { type: 'number', description: '面板角色条目索引（0 起，仅 resolve；默认 0）' },
        budget: { type: 'string', enum: BUDGET_ENUM, description: '临时覆盖预算档位' },
        provider: { type: 'string', description: '显式路由 provider（仅 resolve，需与 model 同时提供）' },
        model: { type: 'string', description: '显式路由 model' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: '显式路由 effort（可选）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const action = typeof args.action === 'string' ? args.action : ''
      if (action === 'list') {
        const budget = args.budget === undefined ? undefined : parseBudget(args.budget)
        if (args.budget !== undefined && !budget) return bad(`budget 必须是 ${BUDGET_ENUM.join(' | ')}`)
        const parent = parentRouteOf(exec.agent)
        const all = await deps.roles.resolveAll({ ...(budget ? { budgetOverride: budget } : {}), ...(parent ? { parent } : {}) })
        const info = await deps.roles.snapshotInfo()
        return toolOk(summarizeRoles(all), { ...all, revision: info.revision, source: info.source, readOnly: info.readOnly })
      }
      if (action === 'resolve') {
        if (typeof args.role !== 'string' || !args.role.trim()) return bad('resolve 需要 role（规范角色名）')
        const budget = args.budget === undefined ? undefined : parseBudget(args.budget)
        if (args.budget !== undefined && !budget) return bad(`budget 必须是 ${BUDGET_ENUM.join(' | ')}`)
        const hasProvider = typeof args.provider === 'string' && args.provider.trim() !== ''
        const hasModel = typeof args.model === 'string' && args.model.trim() !== ''
        const hasEffort = typeof args.effort === 'string' && args.effort.trim() !== ''
        if ((hasProvider || hasModel || hasEffort) && !(hasProvider && hasModel)) return bad('显式路由需同时提供 provider 与 model')
        if (
          args.panel_index !== undefined &&
          (typeof args.panel_index !== 'number' || !Number.isInteger(args.panel_index) || (args.panel_index as number) < 0)
        )
          return bad('panel_index 必须是非负整数')
        const parent = parentRouteOf(exec.agent)
        const r = await deps.roles.resolve(args.role, {
          ...(budget ? { budgetOverride: budget } : {}),
          ...(parent ? { parent } : {}),
          ...(args.panel_index !== undefined ? { panelIndex: args.panel_index as number } : {}),
          ...(hasProvider && hasModel
            ? {
                argsRoute: {
                  provider: String(args.provider),
                  model: String(args.model),
                  ...(hasEffort ? { effort: String(args.effort) } : {}),
                },
              }
            : {}),
        })
        if (!r.ok) return toolFail(r)
        const v = r.value
        const lines = [
          `角色：${v.role}（${v.def.panel ? '面板' : '单值'}）`,
          `配置：${v.configuredText}`,
          `生效列表：${v.resolution.effective.map((e, i) => `${i === v.pickedIndex ? '▶ ' : '  '}${i}. ${summarizeEffective(e)}`).join('\n')}`,
          `选用：${v.effectiveSummary}（via=${v.resolution.via}${v.resolution.degraded ? ', degraded' : ''}）`,
          `预算：${v.resolution.budget}${v.resolution.problems.length ? `\n问题：${v.resolution.problems.map((p) => `${p.code}: ${p.message}`).join('；')}` : ''}`,
        ]
        return toolOk(lines.join('\n'), {
          role: v.role,
          panel: v.def.panel,
          configured: v.resolution.configured,
          configuredText: v.configuredText,
          effective: v.resolution.effective.map(summarizeEffective),
          pickedIndex: v.pickedIndex,
          effectiveSummary: v.effectiveSummary,
          via: v.resolution.via,
          degraded: v.resolution.degraded,
          budget: v.resolution.budget,
          problems: v.resolution.problems.map((p) => ({
            code: p.code,
            message: p.message,
            hint: p.hint,
            ...(p.suggestions ? { suggestions: p.suggestions } : {}),
          })),
        })
      }
      return bad('action 必须是 list | resolve')
    },
  }

  const models: ToolSpec = {
    name: 'pstack_models',
    description:
      '查看宿主可用模型路由（provider/model/efforts/vendor/宿主策略是否允许/是否默认），或查询单个模型详情（同时提供 provider 与 model）。可用 refresh=true 强制刷新目录缓存。不返回任何密钥。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: '过滤 provider；或与 model 一起查询详情' },
        model: { type: 'string', description: '与 provider 一起查询单个模型详情' },
        refresh: { type: 'boolean', description: '强制刷新目录缓存' },
      },
      additionalProperties: false,
    },
    async execute(args) {
      if (typeof args.provider === 'string' && args.provider && typeof args.model === 'string' && args.model) {
        const d = await deps.catalog.resolveDetail(args.provider, args.model)
        if (!d.ok)
          return toolFailCode(
            d.reason === 'NOT_FOUND' ? 'PSTACK_ROUTE_NOT_FOUND' : 'PSTACK_CATALOG_UNAVAILABLE',
            d.message || '无法解析模型详情',
            '运行 pstack_models 刷新目录后重试',
          )
        const detailLines = [
          `模型：${args.provider}/${args.model}`,
          `efforts：${d.detail.efforts.join(', ') || '（无显式 effort）'}`,
          `默认 effort：${d.detail.defaultEffort ?? '—'}`,
        ]
        if (d.detail.vendor) detailLines.push(`Vendor：${d.detail.vendor}`)
        if (d.detail.contextWindow) detailLines.push(`上下文窗口：${d.detail.contextWindow}`)
        return toolOk(detailLines.join('\n'), { provider: args.provider, model: args.model, ...d.detail })
      }
      const all = await deps.catalog.listRoutes(args.refresh === true)
      const filterProvider = typeof args.provider === 'string' && args.provider ? args.provider : undefined
      const routes = filterProvider ? all.routes.filter((r) => r.provider === filterProvider) : all.routes
      const lines = [
        `目录：${all.ok ? '可用' : '不可用'}；策略：${all.policyMode}${all.defaultRoute ? `；默认：${all.defaultRoute.provider}/${all.defaultRoute.model}` : ''}；路由数：${routes.length}`,
      ]
      for (const r of routes.slice(0, 80)) {
        const marks = `${r.policyAllowed ? '' : ' [策略禁止]'}${r.isDefault ? ' [默认]' : ''}`
        const effortText = r.efforts.length ? ` efforts=${r.efforts.join('/')}${r.defaultEffort ? `(默认${r.defaultEffort})` : ''}` : ''
        lines.push(`- ${r.provider}/${r.model}${marks}${effortText}${r.vendor ? ` vendor=${r.vendor}` : ''}`)
      }
      if (routes.length > 80) lines.push(`… 其余 ${routes.length - 80} 条已省略`)
      if (all.errors.length) lines.push(`提供商错误：${all.errors.map((e) => `${e.provider}: ${e.message}`).join('；')}`)
      return toolOk(lines.join('\n'), {
        ok: all.ok,
        degraded: all.degraded,
        policyMode: all.policyMode,
        defaultRoute: all.defaultRoute ?? null,
        routes: routes.slice(0, 200),
        total: routes.length,
        errors: all.errors,
        generatedAt: all.generatedAt,
      })
    },
  }

  return [setup, roles, models]
}
