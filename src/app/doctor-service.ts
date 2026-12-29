/**
 * DoctorService（15 §5）：无副作用只读诊断，单检查聚合；每项带 status/detail/hint/ms。
 * 依赖通过 ToolProbePort 注入，便于宿主与单测替换。
 */
import { randomBytes } from 'node:crypto'
import { PLUGIN_VERSION, HOST_FLOOR } from '../shared/constants.js'
import { isAtLeast } from '../shared/semver.js'
import { SCRIPT_DESCRIPTORS, isScriptId } from '../domain/script/registry.js'
import type { DoctorCheck, DoctorReport } from './ports.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FilePort, Settings } from './ports.js'
import type { RoleService } from './role-service.js'
import type { ModelCatalogService } from './model-catalog.js'
import type { SkillCatalog } from './skill-catalog.js'
import type { ScriptService } from './script-service.js'
import type { ObservabilityService } from './observability.js'

export interface ToolProbeResult { found: boolean; path?: string; version?: string }

export interface ToolProbePort {
  hostVersion: string
  nodeVersion: string
  capabilities: Record<string, boolean>
  presetsRegistered: string[]
  skillsProviderRegistered: boolean
  webApiMounted: boolean
  configValid: boolean
  which(name: 'gh' | 'git' | 'node' | 'sh' | 'bun' | 'rg' | 'mise' | 'java' | 'lean'): Promise<ToolProbeResult>
  ghAuth(): Promise<{ authed: boolean; detail?: string }>
}

export interface ToolRestrictionReport {
  apiAvailable: boolean
  enabled: boolean
  agents: number
  restricted: number
  unsupported: number
  failed: number
  deniedTools: string[]
}

export class DoctorService {
  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      settings: () => Settings
      roles: RoleService
      catalog: ModelCatalogService
      skills: SkillCatalog
      scripts: ScriptService
      observability: ObservabilityService
      probe: ToolProbePort
      toolRestriction?: () => ToolRestrictionReport
    },
  ) {}

  async run(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = []
    const runCheck = async (id: string, title: string, fn: () => Promise<Omit<DoctorCheck, 'id' | 'title' | 'ms'>>): Promise<void> => {
      const t0 = this.deps.clock.now()
      try {
        const r = await fn()
        checks.push({ id, title, ms: this.deps.clock.now() - t0, ...r })
      } catch (e) {
        checks.push({ id, title, status: 'fail', detail: `检查异常：${e instanceof Error ? e.message : String(e)}`, hint: '查看插件日志', ms: this.deps.clock.now() - t0 })
      }
    }

    await runCheck('host.version', '宿主版本', async () => {
      const v = this.deps.probe.hostVersion || 'unknown'
      if (v.startsWith('0.0.0') || v === 'unknown') return { status: 'warn', detail: `宿主版本未知（${v}）；最低要求 ${HOST_FLOOR}，无上界`, hint: '在 DSH 中确认版本；API 探测仍会逐项检查' }
      const atLeast = isAtLeast(v, HOST_FLOOR)
      if (atLeast === null) return { status: 'warn', detail: `无法解析宿主版本 "${v}"（要求 ≥${HOST_FLOOR}，无上界）`, hint: '确认 DSH 版本格式' }
      if (!atLeast) return { status: 'fail', detail: `宿主 ${v} 低于最低要求 ${HOST_FLOOR}`, hint: '升级 DSH；本插件不限制宿主版本上界' }
      return { status: 'ok', detail: `宿主 ${v}（≥${HOST_FLOOR}，无上界）· node ${this.deps.probe.nodeVersion} · 插件 v${PLUGIN_VERSION}` }
    })

    await runCheck('host.capabilities', '宿主能力探测', async () => {
      const caps = this.deps.probe.capabilities
      const required: [string, string][] = [['tools', '工具注册'], ['skills', '技能'], ['subagents', '子代理'], ['systemPrompt', '系统提示'], ['commands', '命令']]
      const missingReq = required.filter(([k]) => !caps[k]).map(([, n]) => n)
      const optional: [string, string][] = [['llm', '模型目录'], ['agentPresets', 'Agent 预设'], ['webServer', 'Web API（UI 数据）']]
      const missingOpt = optional.filter(([k]) => !caps[k]).map(([, n]) => n)
      const detail = `可用：${Object.entries(caps).filter(([, v]) => v).map(([k]) => k).join(', ') || '无'}`
      if (missingReq.length) return { status: 'fail', detail: `${detail}；缺失必需能力：${missingReq.join('、')}`, hint: '升级 DSH 或检查插件加载顺序' }
      if (missingOpt.length) return { status: 'warn', detail: `${detail}；缺失可选能力：${missingOpt.join('、')}`, hint: '缺失项会降级（如 UI 数据不可用、预设不可用）' }
      return { status: 'ok', detail }
    })

    await runCheck('config.plugin', '插件配置归一化', async () => {
      if (this.deps.probe.configValid) return { status: 'ok', detail: '插件配置有效（非法/越界项会自动回退默认并记录 warning）' }
      return { status: 'warn', detail: '插件配置包含非法/越界项，已回退默认值', hint: '查看插件日志中 config.warning 字段并修正 cordis 配置' }
    })

    await runCheck('config', '角色配置 models.json', async () => {
      const info = await this.deps.roles.snapshotInfo()
      const base = `source=${info.source}, budget=${info.budget}, roles=${info.configuredRoles.length}/9`
      if (info.readOnly) return { status: 'fail', detail: `${base}；配置来自更高版本，当前只读`, hint: '升级 dsh-pstack-plus' }
      if (info.source === 'recovered') return { status: 'warn', detail: `${base}；检测到损坏并已重置为默认（损坏文件已隔离）`, hint: '重新配置角色，或从 backups/ 手动恢复' }
      if (info.source === 'backup') return { status: 'warn', detail: `${base}；已从 models.json.bak 自动恢复`, hint: '确认恢复后的配置是否符合预期' }
      if (info.migratedFrom !== undefined) return { status: 'ok', detail: `${base}；已从 v${info.migratedFrom} 自动迁移到 v2` }
      return { status: 'ok', detail: `${base}${info.exists ? '' : '（尚未创建，使用默认值）'}` }
    })

    await runCheck('storage', '数据目录可写性', async () => {
      const p = `${this.deps.paths.base}/.doctor-${randomBytes(4).toString('hex')}.tmp`
      try {
        await this.deps.files.mkdirp(this.deps.paths.base)
        await this.deps.files.writeTextAtomic(p, 'ok')
        const back = await this.deps.files.readText(p)
        await this.deps.files.remove(p)
        if (back !== 'ok') return { status: 'fail', detail: '写入后读回不一致', hint: '检查磁盘/杀毒软件干扰' }
        return { status: 'ok', detail: `${this.deps.paths.base} 可读写（models/logs/sessions/scratch/backups 就地创建）` }
      } catch (e) {
        return { status: 'fail', detail: `不可写：${e instanceof Error ? e.message : String(e)}`, hint: '检查目录权限与磁盘空间' }
      }
    })

    await runCheck('skills', '技能目录与编译产物', async () => {
      if (!this.deps.settings().skillsEnabled) return { status: 'skipped', detail: 'skills.enabled=false（技能提供器未注册）' }
      if (!this.deps.probe.skillsProviderRegistered) return { status: 'fail', detail: '技能提供器未注册（可能 manifest 校验失败）', hint: '重新运行 node scripts/build-skills.mjs 并重装' }
      const err = this.deps.skills.error
      if (err) return { status: 'fail', detail: `manifest 校验失败：${err}`, hint: '重新构建/重装插件' }
      const n = this.deps.skills.skillCount
      const hash = this.deps.skills.compiledHash.slice(0, 12)
      if (n < 60) return { status: 'warn', detail: `${n}/60 个技能可用，compiledHash=${hash}`, hint: '部分 SKILL.md 缺失，重新安装插件' }
      return { status: 'ok', detail: `${n} 个技能（1 个 modelInvocable=setup-pstack），compiledHash=${hash}` }
    })

    await runCheck('catalog', '模型目录与宿主策略', async () => {
      const [snap, policy] = await Promise.all([this.deps.catalog.snapshot(), this.deps.catalog.resolvePolicy()])
      if (!this.deps.probe.capabilities['llm']) return { status: 'warn', detail: 'llm 服务不可用：显式模型角色将降级为 inherit-parent（degraded）', hint: '检查模型 provider 配置；显式传 model 会硬失败' }
      const okProv = snap.providers.filter((p) => p.status === 'ok')
      const models = okProv.reduce((n, p) => n + p.models.length, 0)
      const pol = policy.mode === 'unrestricted' ? 'unrestricted' : policy.mode === 'allowlist' ? `allowlist(${policy.allowedRoutes?.length ?? 0})` : 'unavailable'
      if (policy.mode === 'unavailable') return { status: 'warn', detail: `策略读取失败（${policy.error ?? '未知'}）；显式路由一律拒绝`, hint: '在宿主设置检查 subagentModelSelection' }
      if (!snap.ok) return { status: 'warn', detail: `目录不可用：${snap.errors.map((e) => e.provider).join(',') || '无可用 provider'}；policy=${pol}`, hint: '检查 provider 登录/网络后刷新' }
      const errs = snap.errors.length ? `；失败 provider：${snap.errors.map((e) => e.provider).join(',')}` : ''
      return { status: snap.errors.length ? 'warn' : 'ok', detail: `${okProv.length} providers / ${models} models；policy=${pol}${errs}` }
    })

    await runCheck('roles', '角色解析试运行（9 角色）', async () => {
      const all = await this.deps.roles.resolveAll()
      const bad = all.roles.filter((r) => r.problems.length > 0 && r.via === 'error')
      const degraded = all.roles.filter((r) => r.degraded)
      const configured = all.roles.filter((r) => r.configured).length
      if (bad.length) return { status: 'fail', detail: `${bad.length} 个角色解析失败（已配置 ${configured}/9）：${bad.map((r) => `${r.role}→${r.problems[0]?.code}`).join('；')}`, hint: '打开 pstack_roles 或面板修正对应角色' }
      if (degraded.length) return { status: 'warn', detail: `${degraded.length} 个角色降级为 inherit-parent：${degraded.map((r) => r.role).join('、')}`, hint: '目录/策略恢复后重试' }
      return { status: 'ok', detail: `9 个角色全部可解析（已配置 ${configured}）；budget=${all.budget}` }
    })

    await runCheck('presets', '委派预设 / Persona 通道', async () => {
      const expected = ['poteto-agent', 'comment-sicko', 'pstack-readonly']
      const missing = expected.filter((p) => !this.deps.probe.presetsRegistered.includes(p))
      if (missing.length) {
        return {
          status: 'warn', detail: `已加载：${this.deps.probe.presetsRegistered.join(', ') || '无'}；缺失：${missing.join(', ')}`,
          hint: '缺失预设的 persona 文本不可用（pstack_subagent 会回退到内置降级提示）；general 始终可用',
        }
      }
      const spawn = this.deps.probe.capabilities['spawnProvider'] === true
      const fork = this.deps.probe.capabilities['forkProvider'] === true
      if (!spawn && !fork) {
        return {
          status: 'warn', detail: `已加载：${this.deps.probe.presetsRegistered.join(', ') || '无'}；宿主未注册 spawn/fork 子代理 provider，委派工具不可用`,
          hint: '在宿主启用 dsh-subagent-spawn-in-process（首选）或 dsh-subagent-fork-in-process',
        }
      }
      const picked = spawn ? 'spawn（全新上下文，首选）' : 'fork（继承父上下文回退）'
      return { status: 'ok', detail: `已加载：${this.deps.probe.presetsRegistered.join(', ')}；委派 provider=${picked}（pstack 预设统一以受控 prompt 前缀注入 persona，不传宿主 agentPreset id）` }
    })

    await runCheck('tool.gh', 'GitHub CLI (gh)', async () => {
      const r = await this.deps.probe.which('gh')
      if (!r.found) return { status: 'warn', detail: '未找到 gh：watch-pr 不可用', hint: '安装 GitHub CLI 并执行 gh auth login（详见 hooks）' }
      const auth = await this.deps.probe.ghAuth()
      if (!auth.authed) return { status: 'warn', detail: `gh 已安装${r.version ? ` (${r.version})` : ''}，但未登录`, hint: '执行 gh auth login 或设置 GH_TOKEN（doctor 不读取 token 内容）' }
      return { status: 'ok', detail: `gh 可用${r.version ? ` (${r.version})` : ''}，已认证` }
    })

    await runCheck('tool.git', 'Git', async () => {
      const r = await this.deps.probe.which('git')
      return r.found ? { status: 'ok', detail: `git 可用${r.version ? ` (${r.version})` : ''}` } : { status: 'warn', detail: '未找到 git：watch-pr / worktree-audit 不可用', hint: '安装 Git 并加入 PATH' }
    })

    await runCheck('tool.node', 'Node 运行时', async () => {
      const r = await this.deps.probe.which('node')
      const v = r.version ?? this.deps.probe.nodeVersion
      const okVer = isAtLeast(v, '22.18.0')
      if (!r.found && !this.deps.probe.nodeVersion) return { status: 'fail', detail: '未找到 node 运行时', hint: '安装 Node ≥22.18（宿主自带）' }
      if (okVer) return { status: 'ok', detail: `node ${v}（支持 TypeScript 类型剥离）` }
      return {
        status: 'warn', detail: `node ${v} 低于 22.18：statechart/watch-pr 的 .ts 入口可能不可用`,
        hint: '使用宿主自带 Node 24 或升级 PATH 中的 node',
      }
    })

    await runCheck('tool.sh', 'POSIX sh', async () => {
      const r = await this.deps.probe.which('sh')
      if (r.found) return { status: 'ok', detail: `sh 可用${r.path ? `（${r.path}）` : ''}` }
      return { status: 'warn', detail: '未找到 sh：worktree-audit 将返回 SCRIPT_RUNTIME_MISSING（其他脚本不受影响）', hint: 'Windows 可安装 Git Bash 或 WSL；PATH 中提供 sh' }
    })

    await runCheck('tool.extras', '可选工具链（bun/rg/mise/java/lean）', async () => {
      const names = ['bun', 'rg', 'mise', 'java', 'lean'] as const
      const res = await Promise.all(names.map(async (n) => [n, await this.deps.probe.which(n)] as const))
      const found = res.filter(([, r]) => r.found).map(([n, r]) => `${n}${r.version ? ` ${r.version}` : ''}`)
      const missing = res.filter(([, r]) => !r.found).map(([n]) => n)
      if (missing.length) {
        return {
          status: 'warn', detail: `可用：${found.join(', ') || '无'}；缺失：${missing.join(', ')}`,
          hint: '缺失仅影响对应脚本：mise/java 用于 statechart TLA+，lean 用于 Lean 证明，bun 非必需（使用 node），rg 仅辅助',
        }
      }
      return { status: 'ok', detail: `全部可用：${found.join(', ')}` }
    })

    await runCheck('scripts', '脚本运行器', async () => {
      const s = this.deps.settings()
      const ids = Object.keys(SCRIPT_DESCRIPTORS).filter((id) => isScriptId(id))
      const recent = this.deps.scripts.listJobs(50)
      const failed = recent.filter((j) => j.status !== 'succeeded' && j.status !== 'running').length
      if (!s.scripts.enabled) return { status: 'skipped', detail: 'scripts.enabled=false（pstack_script 已关闭）' }
      return {
        status: recent.length && failed === recent.length ? 'warn' : 'ok',
        detail: `已启用；白名单 ${ids.length} 个脚本；并发上限 2；超时默认 ${Math.round(s.scripts.timeoutMs / 1000)}s（上限 600s）；近期任务 ${recent.length}（失败 ${failed}）`,
      }
    })

    await runCheck('workflow.toolRestriction', '工作流工具收拢（FR-MODE-04）', async () => {
      if (!this.deps.toolRestriction) return { status: 'skipped', detail: '未注入工具收拢状态提供者' }
      const r = this.deps.toolRestriction()
      if (!r.enabled) return { status: 'skipped', detail: 'workflow.enabled=false 或 workflow.restrictNativeTools=false（仅提示词引导，不修改工具面）' }
      if (!r.apiAvailable) return { status: 'warn', detail: '宿主未提供 tools.restrict：模式开启时仅在提示词引导使用 pstack_subagent，不虚报强制收拢', hint: '升级宿主或保持默认；核心委派/提醒不受影响' }
      const names = r.deniedTools.join(', ')
      if (r.failed > 0) return { status: 'warn', detail: `已收拢 ${r.restricted} 个 agent；${r.failed} 个失败（${names} 仍可见）`, hint: '查看插件日志 workflow.tool_restrict_failed；模式关闭会解除已收拢项' }
      if (r.unsupported > 0) return { status: 'warn', detail: `已收拢 ${r.restricted} 个 agent；${r.unsupported} 个 agent 作用域缺少 tools.restrict`, hint: '该部分 agent 保持未收拢，仅提示词引导' }
      if (r.restricted > 0) return { status: 'ok', detail: `已收拢 ${r.restricted}/${r.agents} 个 agent（deny ${names}）；关闭模式或卸载即恢复` }
      return { status: 'ok', detail: `API 可用；当前 ${r.agents} 个 agent 未处于工作流模式（开启模式后 deny ${names}）` }
    })

    await runCheck('web.api', 'Web API 与 UI 通道', async () => {
      if (!this.deps.settings().uiEnabled) return { status: 'skipped', detail: 'ui.enabled=false' }
      if (!this.deps.probe.webApiMounted) return { status: 'warn', detail: 'Web API 未挂载（webServer 不可用或注册失败）：面板将显示只读降级提示', hint: '确认 DSH 提供 webServer 服务' }
      return { status: 'ok', detail: 'Web API 已挂载（仅本机/宿主鉴权通道；回环校验开启）' }
    })

    const overall: DoctorReport['overall'] = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'degraded' : 'ok'
    return {
      overall,
      generatedAt: this.deps.clock.now(),
      host: { version: this.deps.probe.hostVersion, capabilities: { ...this.deps.probe.capabilities }, dshHome: this.deps.paths.home },
      checks,
    }
  }
}