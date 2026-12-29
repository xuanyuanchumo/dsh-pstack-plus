/** Doctor 运行时检查：外部工具链、脚本运行器、工作流工具收拢与 Web API 通道。 */
import { isAtLeast } from '../shared/semver.js'
import { SCRIPT_DESCRIPTORS, isScriptId } from '../domain/script/registry.js'
import type { DoctorCheckDef, DoctorCheckOutcome, DoctorDeps } from './doctor-types.js'

async function ghCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const r = await deps.probe.which('gh')
  if (!r.found) return { status: 'warn', detail: '未找到 gh：watch-pr 不可用', hint: '安装 GitHub CLI 并执行 gh auth login（详见 hooks）' }
  const auth = await deps.probe.ghAuth()
  if (!auth.authed)
    return {
      status: 'warn',
      detail: `gh 已安装${r.version ? ` (${r.version})` : ''}，但未登录`,
      hint: '执行 gh auth login 或设置 GH_TOKEN（doctor 不读取 token 内容）',
    }
  return { status: 'ok', detail: `gh 可用${r.version ? ` (${r.version})` : ''}，已认证` }
}

async function gitCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const r = await deps.probe.which('git')
  return r.found
    ? { status: 'ok', detail: `git 可用${r.version ? ` (${r.version})` : ''}` }
    : { status: 'warn', detail: '未找到 git：watch-pr / worktree-audit 不可用', hint: '安装 Git 并加入 PATH' }
}

async function nodeCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const r = await deps.probe.which('node')
  const v = r.version ?? deps.probe.nodeVersion
  const okVer = isAtLeast(v, '22.18.0')
  if (!r.found && !deps.probe.nodeVersion) return { status: 'fail', detail: '未找到 node 运行时', hint: '安装 Node ≥22.18（宿主自带）' }
  if (okVer) return { status: 'ok', detail: `node ${v}（支持 TypeScript 类型剥离）` }
  return {
    status: 'warn',
    detail: `node ${v} 低于 22.18：statechart/watch-pr 的 .ts 入口可能不可用`,
    hint: '使用宿主自带 Node 24 或升级 PATH 中的 node',
  }
}

async function shCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const r = await deps.probe.which('sh')
  if (r.found) return { status: 'ok', detail: `sh 可用${r.path ? `（${r.path}）` : ''}` }
  return {
    status: 'warn',
    detail: '未找到 sh：worktree-audit 将返回 SCRIPT_RUNTIME_MISSING（其他脚本不受影响）',
    hint: 'Windows 可安装 Git Bash 或 WSL；PATH 中提供 sh',
  }
}

async function extrasCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const names = ['bun', 'rg', 'mise', 'java', 'lean'] as const
  const res = await Promise.all(names.map(async (n) => [n, await deps.probe.which(n)] as const))
  const found = res.filter(([, r]) => r.found).map(([n, r]) => `${n}${r.version ? ` ${r.version}` : ''}`)
  const missing = res.filter(([, r]) => !r.found).map(([n]) => n)
  if (missing.length) {
    return {
      status: 'warn',
      detail: `可用：${found.join(', ') || '无'}；缺失：${missing.join(', ')}`,
      hint: '缺失仅影响对应脚本：mise/java 用于 statechart TLA+，lean 用于 Lean 证明，bun 非必需（使用 node），rg 仅辅助',
    }
  }
  return { status: 'ok', detail: `全部可用：${found.join(', ')}` }
}

async function scriptsCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const s = deps.settings()
  const ids = Object.keys(SCRIPT_DESCRIPTORS).filter((id) => isScriptId(id))
  const recent = deps.scripts.listJobs(50)
  const failed = recent.filter((j) => j.status !== 'succeeded' && j.status !== 'running').length
  if (!s.scripts.enabled) return { status: 'skipped', detail: 'scripts.enabled=false（pstack_script 已关闭）' }
  return {
    status: recent.length && failed === recent.length ? 'warn' : 'ok',
    detail: `已启用；白名单 ${ids.length} 个脚本；并发上限 2；超时默认 ${Math.round(s.scripts.timeoutMs / 1000)}s（上限 600s）；近期任务 ${recent.length}（失败 ${failed}）`,
  }
}

async function toolRestrictionCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  if (!deps.toolRestriction) return { status: 'skipped', detail: '未注入工具收拢状态提供者' }
  const r = deps.toolRestriction()
  if (!r.enabled)
    return { status: 'skipped', detail: 'workflow.enabled=false 或 workflow.restrictNativeTools=false（仅提示词引导，不修改工具面）' }
  if (!r.apiAvailable)
    return {
      status: 'warn',
      detail: '宿主未提供 tools.restrict：模式开启时仅在提示词引导使用 pstack_subagent，不虚报强制收拢',
      hint: '升级宿主或保持默认；核心委派/提醒不受影响',
    }
  const names = r.deniedTools.join(', ')
  if (r.failed > 0)
    return {
      status: 'warn',
      detail: `已收拢 ${r.restricted} 个 agent；${r.failed} 个失败（${names} 仍可见）`,
      hint: '查看插件日志 workflow.tool_restrict_failed；模式关闭会解除已收拢项',
    }
  if (r.unsupported > 0)
    return {
      status: 'warn',
      detail: `已收拢 ${r.restricted} 个 agent；${r.unsupported} 个 agent 作用域缺少 tools.restrict`,
      hint: '该部分 agent 保持未收拢，仅提示词引导',
    }
  if (r.restricted > 0)
    return { status: 'ok', detail: `已收拢 ${r.restricted}/${r.agents} 个 agent（deny ${names}）；关闭模式或卸载即恢复` }
  return { status: 'ok', detail: `API 可用；当前 ${r.agents} 个 agent 未处于工作流模式（开启模式后 deny ${names}）` }
}

async function webApiCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  if (!deps.settings().uiEnabled) return { status: 'skipped', detail: 'ui.enabled=false' }
  if (!deps.probe.webApiMounted)
    return {
      status: 'warn',
      detail: 'Web API 未挂载（webServer 不可用或注册失败）：面板将显示只读降级提示',
      hint: '确认 DSH 提供 webServer 服务',
    }
  return { status: 'ok', detail: 'Web API 已挂载（仅本机/宿主鉴权通道；回环校验开启）' }
}

export const runtimeChecks: DoctorCheckDef[] = [
  { id: 'tool.gh', title: 'GitHub CLI (gh)', run: ghCheck },
  { id: 'tool.git', title: 'Git', run: gitCheck },
  { id: 'tool.node', title: 'Node 运行时', run: nodeCheck },
  { id: 'tool.sh', title: 'POSIX sh', run: shCheck },
  { id: 'tool.extras', title: '可选工具链（bun/rg/mise/java/lean）', run: extrasCheck },
  { id: 'scripts', title: '脚本运行器', run: scriptsCheck },
  { id: 'workflow.toolRestriction', title: '工作流工具收拢（FR-MODE-04）', run: toolRestrictionCheck },
  { id: 'web.api', title: 'Web API 与 UI 通道', run: webApiCheck },
]
