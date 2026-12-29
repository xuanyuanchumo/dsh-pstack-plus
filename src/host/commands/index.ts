/** 斜杠命令：/pstack-mode /pstack-doctor /pstack-status /pstack-roles（不产生模型轮次）。 */
import type { HostCommandService } from '../adapters/types.js'
import type { RoleService } from '../../app/role-service.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import type { DoctorService } from '../../app/doctor-service.js'
import type { DelegationService } from '../../app/delegation-service.js'
import type { ScriptService } from '../../app/script-service.js'
import type { ModelCatalogService } from '../../app/model-catalog.js'
import type { Settings } from '../../app/ports.js'
import { summarizeEffective } from '../../domain/roles/resolve.js'
import { parentRouteOf, sessionIdOf } from '../exec-utils.js'
import { registerEffect, toDisposer } from '../effect.js'

export interface CommandDeps {
  roles: RoleService
  workflow: WorkflowService
  doctor: DoctorService
  delegation: DelegationService
  scripts: ScriptService
  catalog: ModelCatalogService
  settings: () => Settings
  readOnlyReason?: () => string | undefined
}

type CmdResult = { kind: 'success' | 'error'; text: string }

const okMsg = (text: string): CmdResult => ({ kind: 'success', text })
const errMsg = (text: string): CmdResult => ({ kind: 'error', text })

function invocationInfo(invocation: unknown): { sid?: string; agent?: Record<string, unknown>; rawInput: string } {
  const inv = (invocation && typeof invocation === 'object' ? invocation : {}) as Record<string, unknown>
  const sid = sessionIdOf(inv)
  const agent = inv.agent && typeof inv.agent === 'object' ? (inv.agent as Record<string, unknown>) : undefined
  const rawInput = typeof inv.rawInput === 'string' ? inv.rawInput.trim() : ''
  return { ...(sid ? { sid } : {}), ...(agent ? { agent } : {}), rawInput }
}

export function registerCommands(ctx: unknown, deps: CommandDeps): () => void {
  const commands = (ctx as { get?: (n: string) => unknown } | undefined)?.get?.('commands') as HostCommandService | undefined
  if (!commands || typeof commands.register !== 'function') return () => {}
  const disposers: (() => void)[] = []
  const reg = (name: string, description: string, handler: (invocation: unknown) => Promise<CmdResult>): void => {
    const off = registerEffect(ctx, () => commands.register({ name, description, handler }), `pstack: command /${name}`)
    disposers.push(toDisposer(off))
  }

  reg('pstack-mode', '管理 pstack 工作流提醒模式：/pstack-mode [on|off|compact|status]', async (inv) => {
    const { sid, rawInput } = invocationInfo(inv)
    if (!sid) return errMsg('缺少会话上下文，无法操作工作流模式')
    const arg = rawInput.split(/\s+/).filter(Boolean)[0]?.toLowerCase() ?? 'status'
    if (arg === 'status') {
      const st = await deps.workflow.status(sid)
      const limit = deps.settings().workflow.maxRemindersPerSession
      return okMsg(
        `工作流模式：${st.state.mode}；提醒 ${st.state.remindersUsed}/${limit}；` +
          `上次提醒 turn=${st.state.lastReminderTurn ?? '—'}；压缩待重置=${st.state.compactPending}`,
      )
    }
    const ro = deps.readOnlyReason?.()
    if (ro) return errMsg(`[PSTACK_HOST_UNSUPPORTED] ${ro}；只读模式下仅允许 /pstack-mode status`)
    if (arg === 'compact') {
      const r = await deps.workflow.resetForCompact(sid)
      return r.ok
        ? okMsg(`已重置压缩后状态：mode=${r.value.mode} remindersUsed=${r.value.remindersUsed}`)
        : errMsg(`[${r.code}] ${r.message}；${r.hint}`)
    }
    if (arg === 'on' || arg === 'off') {
      const r = await deps.workflow.setMode(sid, arg, 'command')
      return r.ok ? okMsg(`工作流模式已切换为 ${r.value.mode}`) : errMsg(`[${r.code}] ${r.message}；${r.hint}`)
    }
    return errMsg('用法：/pstack-mode [on|off|compact|status]')
  })

  reg('pstack-doctor', '运行 pstack 插件只读诊断（宿主/配置/目录/技能/脚本/工作流/UI）', async () => {
    const report = await deps.doctor.run()
    const icon: Record<string, string> = { ok: '✓', warn: '!', fail: '✗', skipped: '-' }
    const lines = [`pstack doctor：${report.overall}（宿主 ${report.host.version}）`]
    for (const c of report.checks) lines.push(`${icon[c.status] ?? '?'} ${c.title}：${c.detail}${c.hint ? `\n   提示：${c.hint}` : ''}`)
    return okMsg(lines.join('\n'))
  })

  reg('pstack-status', '查看当前会话 pstack 状态（工作流/子代理/配置/脚本）', async (inv) => {
    const { sid } = invocationInfo(inv)
    const id = sid ?? 'global'
    const [info, del, policy, jobs] = await Promise.all([
      deps.roles.snapshotInfo(),
      Promise.resolve(deps.delegation.list(id)),
      deps.catalog.resolvePolicy(),
      Promise.resolve(deps.scripts.listJobs(4)),
    ])
    const lines = [
      `会话 ${id}：预算=${info.budget} 配置源=${info.source} 修订=${info.revision}${info.readOnly ? '（只读）' : ''}`,
      `子代理：活跃 ${del.active.length} / 最近 ${del.recent.length}；模型策略：${policy.mode}`,
      `最近脚本：${jobs.length ? jobs.map((j) => `${j.scriptId}:${j.status}`).join('，') : '无'}`,
    ]
    if (sid) {
      const wf = await deps.workflow.status(sid)
      lines.unshift(`工作流：${wf.state.mode}（${wf.state.remindersUsed}/${deps.settings().workflow.maxRemindersPerSession}）`)
    }
    return okMsg(lines.join('\n'))
  })

  reg('pstack-roles', '查看 pstack 角色解析：/pstack-roles [角色名]', async (inv) => {
    const { rawInput, agent } = invocationInfo(inv)
    const role = rawInput.split(/\s+/).filter(Boolean)[0]
    const parent = parentRouteOf(agent)
    if (role) {
      const r = await deps.roles.resolve(role, parent ? { parent } : {})
      if (!r.ok) return errMsg(`[${r.code}] ${r.message}；${r.hint}`)
      const v = r.value
      const picks = v.resolution.effective.map((e, i) => `${i === v.pickedIndex ? '*' : ''}${summarizeEffective(e)}`).join(' | ')
      const via = `via=${v.resolution.via}${v.resolution.degraded ? ', degraded' : ''}`
      const problems = v.resolution.problems.length ? `；问题：${v.resolution.problems.map((p) => p.code).join(',')}` : ''
      return okMsg(`${v.role}：配置=${v.configuredText} ⇒ ${picks}（${via}${problems}）`)
    }
    const all = await deps.roles.resolveAll(parent ? { parent } : {})
    const lines = [`预算=${all.budget}；策略=${all.policyMode}；目录=${all.catalogOk ? '可用' : '不可用'}`]
    for (const r of all.roles) {
      const eff =
        r.problems.length && r.via === 'error'
          ? `ERROR ${r.problems[0].code}`
          : r.effective.map((e, i) => `${i === r.selectedIndex ? '*' : ''}${e}`).join(' | ')
      lines.push(`- ${r.role}: ${eff}${r.degraded ? ' (degraded)' : ''}`)
    }
    return okMsg(lines.join('\n'))
  })

  return () => {
    for (const d of disposers) d()
  }
}
