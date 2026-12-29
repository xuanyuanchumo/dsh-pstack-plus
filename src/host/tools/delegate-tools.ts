/** 委派与状态工具：pstack_subagent / pstack_interrupt / pstack_status。 */
import { BUDGETS, DELEGATE_PRESET_NAMES, MAX_PROMPT_LEN, ROLE_DEFS, type Budget } from '../../shared/constants.js'
import type { DelegationService } from '../../app/delegation-service.js'
import type { RoleService } from '../../app/role-service.js'
import type { ModelCatalogService } from '../../app/model-catalog.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import type { ScriptService } from '../../app/script-service.js'
import type { Settings } from '../../app/ports.js'
import { parentRouteOf, sessionIdOf } from '../exec-utils.js'
import { toolFail, toolFailCode, toolOk, type ToolSpec } from './shared.js'

export function createDelegateTools(deps: {
  delegation: DelegationService
  workflow: WorkflowService
  roles: RoleService
  catalog: ModelCatalogService
  scripts: ScriptService
  settings: () => Settings
}): ToolSpec[] {
  const subagent: ToolSpec = {
    name: 'pstack_subagent',
    description:
      `按 pstack 角色解析路由并派发一个宿主子代理（DSH 原生 subagent，独立上下文，结果回到当前会话）。` +
      `role 必填（9 个规范角色之一）；prompt 为交给子代理的完整任务说明；` +
      `可用 provider+model(+effort) 显式覆盖路由，budget（large|medium|small，或简写 l|m|s）覆盖预算档位；` +
      `panel 角色可用 panel_index 选择条目；preset 可选 ${DELEGATE_PRESET_NAMES.join(' / ')}。` +
      `默认同步等待结果；background=true 时立即返回 rid，可稍后用 pstack_status 查询或 pstack_interrupt 中断；` +
      `timeout_ms 默认 600000。父会话被取消时子代理会收到中断信号。`,
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description:
            '规范角色名（feature / bug-fix / perf-issue / hillclimb / judgment-prose / arena runners / arena cross-judge pool / swarm workers / interrogate reviewers）',
        },
        prompt: { type: 'string', description: `子代理任务说明（1–${MAX_PROMPT_LEN} 字符）` },
        panel_index: { type: 'number', description: '面板角色条目索引（0 起）' },
        preset: { type: 'string', enum: [...DELEGATE_PRESET_NAMES], description: '委派预设（persona/只读约束）' },
        provider: { type: 'string', description: '显式路由 provider（需与 model 同时提供）' },
        model: { type: 'string', description: '显式路由 model' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: '显式路由 effort' },
        budget: { type: 'string', enum: [...BUDGETS], description: '临时覆盖预算档位' },
        timeout_ms: { type: 'number', description: '超时毫秒（默认/上限由配置决定，≤600000）' },
        background: { type: 'boolean', description: 'true 时后台运行并立即返回 rid' },
      },
      required: ['role', 'prompt'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const sid = sessionIdOf(exec)
      if (!sid) return toolFailCode('PSTACK_ARG_INVALID', '缺少会话上下文（exec.agent/session）', '请在真实 DSH 会话中调用 pstack_subagent')
      if (!exec.agent) return toolFailCode('PSTACK_ARG_INVALID', '缺少活跃父代理（exec.agent）', '请在真实 DSH 会话中调用 pstack_subagent')
      const role = typeof args.role === 'string' ? args.role.trim() : ''
      if (!role) return toolFailCode('PSTACK_ARG_INVALID', 'role 必填', '使用 pstack_roles 查看 9 个规范角色名')
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt || prompt.length > MAX_PROMPT_LEN)
        return toolFailCode('PSTACK_ARG_INVALID', `prompt 必须是 1–${MAX_PROMPT_LEN} 字符`, '精简任务说明后重试')
      const hasP = typeof args.provider === 'string' && args.provider.trim() !== ''
      const hasM = typeof args.model === 'string' && args.model.trim() !== ''
      const hasE = typeof args.effort === 'string' && args.effort.trim() !== ''
      if ((hasP || hasM || hasE) && !(hasP && hasM))
        return toolFailCode('PSTACK_ARG_INVALID', '显式路由需同时提供 provider 与 model', '分别传入 provider 与 model，不拼接字符串')
      const budgetRaw = args.budget
      let budgetOverride: Budget | undefined
      if (budgetRaw !== undefined) {
        const map: Record<string, Budget> = { l: 'large', m: 'medium', s: 'small', large: 'large', medium: 'medium', small: 'small' }
        const b = typeof budgetRaw === 'string' ? map[budgetRaw.toLowerCase()] : undefined
        if (!b) return toolFailCode('PSTACK_ARG_INVALID', 'budget 必须是 large|medium|small（或 l|m|s）', '修正 budget 字段')
        budgetOverride = b
      }
      if (
        args.panel_index !== undefined &&
        (typeof args.panel_index !== 'number' || !Number.isInteger(args.panel_index) || args.panel_index < 0)
      ) {
        return toolFailCode('PSTACK_ARG_INVALID', 'panel_index 必须是非负整数', '从 0 开始选择面板条目')
      }
      if (
        args.preset !== undefined &&
        (typeof args.preset !== 'string' || !(DELEGATE_PRESET_NAMES as readonly string[]).includes(args.preset))
      ) {
        return toolFailCode(
          'PSTACK_DELEGATE_PRESET_UNAVAILABLE',
          `未知 preset "${typeof args.preset === 'string' ? args.preset : typeof args.preset}"`,
          `可选：${DELEGATE_PRESET_NAMES.join(' / ')}`,
        )
      }
      if (
        args.timeout_ms !== undefined &&
        (typeof args.timeout_ms !== 'number' || !Number.isFinite(args.timeout_ms) || args.timeout_ms < 1000)
      ) {
        return toolFailCode('PSTACK_ARG_INVALID', 'timeout_ms 必须是 ≥1000 的毫秒数', '省略使用配置默认超时')
      }
      const r = await deps.delegation.delegate({
        parentAgent: exec.agent,
        parentSessionId: sid,
        role,
        prompt,
        ...(args.panel_index !== undefined ? { panelIndex: args.panel_index as number } : {}),
        ...(args.preset !== undefined ? { preset: args.preset as string } : {}),
        ...(budgetOverride ? { budgetOverride } : {}),
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms as number } : {}),
        ...(args.background === true ? { background: true } : {}),
        ...(hasP && hasM
          ? { argsRoute: { provider: String(args.provider), model: String(args.model), ...(hasE ? { effort: String(args.effort) } : {}) } }
          : {}),
        ...(parentRouteOf(exec.agent) ? { parentRoute: parentRouteOf(exec.agent) } : {}),
        ...(exec.signal ? { signal: exec.signal } : {}),
      })
      if (!r.ok)
        return { ...toolFail(r), rid: r.details && typeof r.details === 'object' ? (r.details as Record<string, unknown>).rid : undefined }
      const o = r.value
      const presetLabel = o.presetMode && o.preset !== 'general' ? ` 预设=${o.preset}(${o.presetMode})` : ''
      const header =
        o.status === 'running'
          ? `已后台派发子代理 rid=${o.rid} name=${o.name} 角色=${o.role} 路由=${o.route}${o.degraded ? ' (degraded)' : ''}${presetLabel}（用 pstack_status 查询，pstack_interrupt 中断）`
          : `子代理完成 rid=${o.rid} name=${o.name} 角色=${o.role} 路由=${o.route}${o.degraded ? ' (degraded)' : ''}${presetLabel} 耗时=${Math.round(o.durationMs / 100) / 10}s`
      const summary = o.summary ? `\n摘要：${o.summary}` : ''
      const outputText = typeof o.output === 'string' && o.output && o.output !== o.summary ? `\n输出：\n${o.output}` : ''
      return toolOk(`${header}${summary}${outputText}`, {
        rid: o.rid,
        name: o.name,
        role: o.role,
        status: o.status,
        preset: o.preset,
        ...(o.presetMode ? { presetMode: o.presetMode } : {}),
        ...(o.presetReason ? { presetReason: o.presetReason } : {}),
        ...(o.panelIndex !== undefined ? { panelIndex: o.panelIndex } : {}),
        ...(o.childId ? { childId: o.childId } : {}),
        ...(o.runId ? { runId: o.runId } : {}),
        route: o.route,
        configuredRoute: o.configuredRoute,
        via: o.via,
        degraded: o.degraded,
        ...(o.provider ? { provider: o.provider } : {}),
        ...(o.model ? { model: o.model } : {}),
        ...(o.effort ? { effort: o.effort } : {}),
        ...(o.stopReason ? { stopReason: o.stopReason } : {}),
        ...(o.summary ? { summary: o.summary } : {}),
        ...(o.output !== undefined ? { output: o.output } : {}),
        durationMs: o.durationMs,
        timeoutMs: o.timeoutMs,
      })
    },
  }

  const interrupt: ToolSpec = {
    name: 'pstack_interrupt',
    description:
      '中断当前会话派生的一个活跃 pstack 子代理（target 可为派发返回的 rid、子代理 name/childId）。只能中断本会话派生的子代理；已结束/不存在返回 PSTACK_DELEGATE_NOT_FOUND。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: 'rid / name / childId' } },
      required: ['target'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const sid = sessionIdOf(exec)
      if (!sid || !exec.agent) return toolFailCode('PSTACK_ARG_INVALID', '缺少会话上下文', '请在真实 DSH 会话中调用 pstack_interrupt')
      const target = typeof args.target === 'string' ? args.target.trim() : ''
      if (!target) return toolFailCode('PSTACK_ARG_INVALID', 'target 必填', '传入 pstack_subagent 返回的 rid 或 name')
      const r = await deps.delegation.interrupt(sid, exec.agent, target)
      if (!r.ok) return toolFail(r)
      return toolOk(`已请求中断 rid=${r.value.rid} name=${r.value.name}（当前状态 ${r.value.state}）`, { ...r.value })
    },
  }

  const status: ToolSpec = {
    name: 'pstack_status',
    description:
      '一站式查看当前会话的 pstack 状态：工作流提醒状态（mode/已注入次数/压缩待重置）、本会话子代理列表（活跃+最近）、角色配置摘要（预算/修订/源）、模型目录与策略、最近脚本任务。只读。',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: { verbose: { type: 'boolean', description: '包含最近子代理明细' } },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const sid = sessionIdOf(exec) ?? 'global'
      const [wf, del, info, policy, snap] = await Promise.all([
        sid === 'global' ? Promise.resolve(null) : deps.workflow.status(sid),
        Promise.resolve(deps.delegation.list(sid)),
        deps.roles.snapshotInfo(),
        deps.catalog.resolvePolicy(),
        deps.catalog.snapshot(),
      ])
      const jobs = deps.scripts.listJobs(6)
      const st = deps.settings()
      const lines = [
        `会话：${sid}（预算 ${info.budget}，配置源 ${info.source}${info.readOnly ? ' / 只读' : ''}，修订 ${info.revision}${info.lastCorruption ? '；最近损坏：' + info.lastCorruption : ''}）`,
        `工作流：${
          wf
            ? `mode=${wf.state.mode} remindersUsed=${wf.state.remindersUsed}/${st.workflow.maxRemindersPerSession} ` +
              `lastTurn=${wf.state.lastReminderTurn ?? '—'} compactPending=${wf.state.compactPending}`
            : '无会话上下文'
        }`,
        `子代理：活跃 ${del.active.length}，最近 ${del.recent.length}（上限 ${st.delegate.maxActivePerParent}/父，深度 ≤${st.delegate.maxDepth}）`,
      ]
      if (del.active.length) {
        for (const d of del.active.slice(0, 10))
          lines.push(`  ● ${d.name} rid=${d.rid} role=${d.role} state=${d.state}${d.childId ? ` child=${d.childId}` : ''}`)
      }
      if (args.verbose === true) {
        for (const d of del.recent.slice(0, 10))
          lines.push(`  ○ ${d.name} rid=${d.rid} role=${d.role} state=${d.state}${d.errorCode ? ` code=${d.errorCode}` : ''}`)
      }
      const okProviders = snap.providers.filter((p) => p.status === 'ok').length
      const modelCount = snap.providers.reduce((n, p) => n + p.models.length, 0)
      const defaultRouteText = policy.defaultRoute ? `；宿主默认=${policy.defaultRoute.provider}/${policy.defaultRoute.model}` : ''
      lines.push(
        `模型目录：${snap.ok ? '可用' : '不可用'}（providers=${okProviders}, models=${modelCount}）；策略=${policy.mode}${defaultRouteText}`,
      )
      lines.push(
        `脚本：${
          jobs.length
            ? jobs
                .slice(0, 4)
                .map((j) => `${j.scriptId}:${j.status}(${j.jobId})`)
                .join('，')
            : '无最近任务'
        }`,
      )
      return toolOk(lines.join('\n'), {
        sessionId: sid,
        workflow: wf ? wf.state : null,
        delegation: { active: del.active.map(publicRecord), recent: del.recent.slice(0, 10).map(publicRecord) },
        roles: {
          revision: info.revision,
          source: info.source,
          readOnly: info.readOnly,
          budget: info.budget,
          configured: Object.keys(info.doc.roles).length,
          total: ROLE_DEFS.length,
          backupAvailable: info.backupAvailable,
        },
        catalog: {
          ok: snap.ok,
          policyMode: policy.mode,
          defaultRoute: policy.defaultRoute ?? null,
          models: snap.providers.reduce((n, p) => n + p.models.length, 0),
          errors: snap.errors,
        },
        scripts: { recent: jobs },
        settings: {
          workflow: st.workflow,
          delegate: st.delegate,
          scripts: { enabled: st.scripts.enabled, allow: st.scripts.allow ?? null },
        },
      })
    },
  }

  return [subagent, interrupt, status]
}

function publicRecord(record: unknown): Record<string, unknown> {
  const d = record as Record<string, unknown>
  const keys = [
    'rid',
    'name',
    'role',
    'panelIndex',
    'preset',
    'state',
    'childId',
    'runId',
    'route',
    'configuredRoute',
    'via',
    'degraded',
    'errorCode',
    'timedOut',
    'startedAt',
    'endedAt',
    'durationMs',
    'timeoutMs',
  ]
  const out: Record<string, unknown> = {}
  for (const k of keys) if (d[k] !== undefined) out[k] = d[k]
  return out
}
