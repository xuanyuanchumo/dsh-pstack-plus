/** Doctor 系统层检查：宿主版本/能力、配置、存储后端、技能、目录、角色与委派预设。 */
import { randomBytes } from 'node:crypto'
import { HOST_FLOOR, PLUGIN_VERSION } from '../shared/constants.js'
import { isAtLeast } from '../shared/semver.js'
import type { PresetReason } from './ports.js'
import type { DoctorCheckDef, DoctorCheckOutcome, DoctorDeps } from './doctor-types.js'

function presetReasonLabel(reason: PresetReason): string {
  switch (reason) {
    case 'general':
      return 'general 直通'
    case 'native':
      return '宿主原生 agentPreset'
    case 'native-ready':
      return '宿主原生预设就绪'
    case 'partial':
      return '部分预设原生就绪，其余回退 prompt 前缀'
    case 'provider-unavailable':
      return '宿主无可用子代理 provider'
    case 'provider-lacks-agentPreset':
      return '当前 provider 不支持 agentPreset'
    case 'provider-inherits-parent-context':
      return '当前 provider 继承父上下文，无法独立选预设'
    case 'host-preset-registry-empty':
      return '宿主未注册任何 agentPreset'
    case 'host-preset-missing':
      return '宿主未注册同名原生预设'
  }
}

async function hostVersionCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const v = deps.probe.hostVersion || 'unknown'
  if (v.startsWith('0.0.0') || v === 'unknown')
    return {
      status: 'warn',
      detail: `宿主版本未知（${v}）；最低要求 ${HOST_FLOOR}，无上界`,
      hint: '在 DSH 中确认版本；API 探测仍会逐项检查',
    }
  const atLeast = isAtLeast(v, HOST_FLOOR)
  if (atLeast === null)
    return { status: 'warn', detail: `无法解析宿主版本 "${v}"（要求 ≥${HOST_FLOOR}，无上界）`, hint: '确认 DSH 版本格式' }
  if (!atLeast) return { status: 'fail', detail: `宿主 ${v} 低于最低要求 ${HOST_FLOOR}`, hint: '升级 DSH；本插件不限制宿主版本上界' }
  return { status: 'ok', detail: `宿主 ${v}（≥${HOST_FLOOR}，无上界）· node ${deps.probe.nodeVersion} · 插件 v${PLUGIN_VERSION}` }
}

async function hostCapabilitiesCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const caps = deps.probe.capabilities
  const required: [string, string][] = [
    ['tools', '工具注册'],
    ['skills', '技能'],
    ['subagents', '子代理'],
    ['systemPrompt', '系统提示'],
    ['commands', '命令'],
  ]
  const missingReq = required.filter(([k]) => !caps[k]).map(([, n]) => n)
  const optional: [string, string][] = [
    ['llm', '模型目录'],
    ['agentPresets', 'Agent 预设'],
    ['webServer', 'Web API（UI 数据）'],
  ]
  const missingOpt = optional.filter(([k]) => !caps[k]).map(([, n]) => n)
  const detail = `可用：${
    Object.entries(caps)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(', ') || '无'
  }`
  if (missingReq.length)
    return { status: 'fail', detail: `${detail}；缺失必需能力：${missingReq.join('、')}`, hint: '升级 DSH 或检查插件加载顺序' }
  if (missingOpt.length)
    return {
      status: 'warn',
      detail: `${detail}；缺失可选能力：${missingOpt.join('、')}`,
      hint: '缺失项会降级（如 UI 数据不可用、预设不可用）',
    }
  return { status: 'ok', detail }
}

async function configPluginCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  if (deps.probe.configValid) return { status: 'ok', detail: '插件配置有效（非法/越界项会自动回退默认并记录 warning）' }
  return { status: 'warn', detail: '插件配置包含非法/越界项，已回退默认值', hint: '查看插件日志中 config.warning 字段并修正 cordis 配置' }
}

async function configRolesCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const info = await deps.roles.snapshotInfo()
  const base = `source=${info.source}, budget=${info.budget}, roles=${info.configuredRoles.length}/9`
  if (info.readOnly) return { status: 'fail', detail: `${base}；配置来自更高版本，当前只读`, hint: '升级 dsh-pstack-plus' }
  if (info.source === 'recovered')
    return { status: 'warn', detail: `${base}；检测到损坏并已重置为默认（损坏文件已隔离）`, hint: '重新配置角色，或从 backups/ 手动恢复' }
  if (info.source === 'backup')
    return { status: 'warn', detail: `${base}；已从 models.json.bak 自动恢复`, hint: '确认恢复后的配置是否符合预期' }
  if (info.migratedFrom !== undefined) return { status: 'ok', detail: `${base}；已从 v${info.migratedFrom} 自动迁移到 v2` }
  return { status: 'ok', detail: `${base}${info.exists ? '' : '（尚未创建，使用默认值）'}` }
}

async function storageDirCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const p = `${deps.paths.base}/.doctor-${randomBytes(4).toString('hex')}.tmp`
  let created = false
  try {
    await deps.files.mkdirp(deps.paths.base)
    await deps.files.writeTextAtomic(p, 'ok')
    created = true
    const back = await deps.files.readText(p)
    if (back !== 'ok') return { status: 'fail', detail: '写入后读回不一致', hint: '检查磁盘/杀毒软件干扰' }
    return { status: 'ok', detail: `${deps.paths.base} 可读写（models/logs/sessions/scratch/backups 就地创建）` }
  } catch (e) {
    return { status: 'fail', detail: `不可写：${e instanceof Error ? e.message : String(e)}`, hint: '检查目录权限与磁盘空间' }
  } finally {
    // 无论读回/校验是否失败都清理探测临时文件，避免极端错误路径留下残留。
    if (created) await deps.files.remove(p).catch(() => {})
  }
}

async function storageDomainCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  if (!deps.storageStatus) return { status: 'skipped', detail: '未注入会话状态后端提供者' }
  const s = deps.storageStatus()
  if (s.backend === 'storageDomain') {
    return { status: 'ok', detail: `storageDomain 已连接（pstack_plus_sessions，文件侧车同步镜像；错误 ${s.domainErrors} 次）` }
  }
  if (s.domainAttached) {
    return {
      status: 'warn',
      detail: `storageDomain 写入失败，已回退文件侧车（错误 ${s.domainErrors} 次）`,
      ...(s.lastDomainError ? { hint: `最近错误：${s.lastDomainError.slice(0, 160)}` } : {}),
    }
  }
  const svc = deps.probe.capabilities['storageDomain'] === true
  return {
    status: svc ? 'warn' : 'ok',
    detail: svc
      ? `宿主提供 storageDomain，但域打开失败/尚未就绪；当前使用文件侧车（错误 ${s.domainErrors} 次）`
      : '宿主未提供 storageDomain；使用文件侧车（$DSH_HOME/pstack-plus/sessions）',
    ...(svc ? { hint: '查看插件日志 storage.domain_open_failed；会话状态仍可正常持久化' } : {}),
  }
}

async function skillsCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  if (!deps.settings().skillsEnabled) return { status: 'skipped', detail: 'skills.enabled=false（技能提供器未注册）' }
  if (!deps.probe.skillsProviderRegistered)
    return { status: 'fail', detail: '技能提供器未注册（可能 manifest 校验失败）', hint: '重新运行 node scripts/build-skills.mjs 并重装' }
  const err = deps.skills.error
  if (err) return { status: 'fail', detail: `manifest 校验失败：${err}`, hint: '重新构建/重装插件' }
  const n = deps.skills.skillCount
  const hash = deps.skills.compiledHash.slice(0, 12)
  if (n < 60) return { status: 'warn', detail: `${n}/60 个技能可用，compiledHash=${hash}`, hint: '部分 SKILL.md 缺失，重新安装插件' }
  return { status: 'ok', detail: `${n} 个技能（1 个 modelInvocable=setup-pstack），compiledHash=${hash}` }
}

async function catalogCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const [snap, policy] = await Promise.all([deps.catalog.snapshot(), deps.catalog.resolvePolicy()])
  if (!deps.probe.capabilities['llm'])
    return {
      status: 'warn',
      detail: 'llm 服务不可用：显式模型角色将降级为 inherit-parent（degraded）',
      hint: '检查模型 provider 配置；显式传 model 会硬失败',
    }
  const okProv = snap.providers.filter((p) => p.status === 'ok')
  const models = okProv.reduce((n, p) => n + p.models.length, 0)
  const pol =
    policy.mode === 'unrestricted'
      ? 'unrestricted'
      : policy.mode === 'allowlist'
        ? `allowlist(${policy.allowedRoutes?.length ?? 0})`
        : 'unavailable'
  if (policy.mode === 'unavailable')
    return {
      status: 'warn',
      detail: `策略读取失败（${policy.error ?? '未知'}）；显式路由一律拒绝`,
      hint: '在宿主设置检查 subagentModelSelection',
    }
  if (!snap.ok)
    return {
      status: 'warn',
      detail: `目录不可用：${snap.errors.map((e) => e.provider).join(',') || '无可用 provider'}；policy=${pol}`,
      hint: '检查 provider 登录/网络后刷新',
    }
  const errs = snap.errors.length ? `；失败 provider：${snap.errors.map((e) => e.provider).join(',')}` : ''
  return { status: snap.errors.length ? 'warn' : 'ok', detail: `${okProv.length} providers / ${models} models；policy=${pol}${errs}` }
}

async function rolesCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const all = await deps.roles.resolveAll()
  const bad = all.roles.filter((r) => r.problems.length > 0 && r.via === 'error')
  const degraded = all.roles.filter((r) => r.degraded)
  const configured = all.roles.filter((r) => r.configured).length
  if (bad.length)
    return {
      status: 'fail',
      detail: `${bad.length} 个角色解析失败（已配置 ${configured}/9）：${bad.map((r) => `${r.role}→${r.problems[0]?.code}`).join('；')}`,
      hint: '打开 pstack_roles 或面板修正对应角色',
    }
  if (degraded.length)
    return {
      status: 'warn',
      detail: `${degraded.length} 个角色降级为 inherit-parent：${degraded.map((r) => r.role).join('、')}`,
      hint: '目录/策略恢复后重试',
    }
  return { status: 'ok', detail: `9 个角色全部可解析（已配置 ${configured}）；budget=${all.budget}` }
}

async function presetsCheck(deps: DoctorDeps): Promise<DoctorCheckOutcome> {
  const expected = ['poteto-agent', 'comment-sicko', 'pstack-readonly']
  const missing = expected.filter((p) => !deps.probe.presetsRegistered.includes(p))
  if (missing.length) {
    return {
      status: 'warn',
      detail: `已加载：${deps.probe.presetsRegistered.join(', ') || '无'}；缺失：${missing.join(', ')}`,
      hint: '缺失预设的 persona 文本不可用（pstack_subagent 会回退到内置降级提示）；general 始终可用',
    }
  }
  const spawn = deps.probe.capabilities['spawnProvider'] === true
  const fork = deps.probe.capabilities['forkProvider'] === true
  if (!spawn && !fork) {
    return {
      status: 'warn',
      detail: `已加载：${deps.probe.presetsRegistered.join(', ') || '无'}；宿主未注册 spawn/fork 子代理 provider，委派工具不可用`,
      hint: '在宿主启用 dsh-subagent-spawn-in-process（首选）或 dsh-subagent-fork-in-process',
    }
  }
  const picked = spawn ? 'spawn（全新上下文，首选）' : 'fork（继承父上下文回退）'
  const snap = deps.presetStatus?.()
  if (snap) {
    const nativeText = snap.nativePresets.join(', ') || '无'
    const fallbackText = snap.promptFallbackPresets.join(', ') || '无'
    const reasonText = presetReasonLabel(snap.reason)
    const channel = `native=[${nativeText}]，prompt-fallback=[${fallbackText}]（${reasonText}；provider=${snap.provider ?? '无'}）`
    return {
      status: 'ok',
      detail: `已加载：${deps.probe.presetsRegistered.join(', ')}；委派 provider=${picked}；预设通道：${channel}${snap.strategy === 'prompt-fallback' ? '；受控降级不阻断委派' : ''}`,
    }
  }
  return {
    status: 'ok',
    detail: `已加载：${deps.probe.presetsRegistered.join(', ')}；委派 provider=${picked}（pstack 预设统一以受控 prompt 前缀注入 persona，不传宿主 agentPreset id）`,
  }
}

export const systemChecks: DoctorCheckDef[] = [
  { id: 'host.version', title: '宿主版本', run: hostVersionCheck },
  { id: 'host.capabilities', title: '宿主能力探测', run: hostCapabilitiesCheck },
  { id: 'config.plugin', title: '插件配置归一化', run: configPluginCheck },
  { id: 'config', title: '角色配置 models.json', run: configRolesCheck },
  { id: 'storage', title: '数据目录可写性', run: storageDirCheck },
  { id: 'storage.domain', title: '会话状态存储后端（storageDomain / 文件侧车）', run: storageDomainCheck },
  { id: 'skills', title: '技能目录与编译产物', run: skillsCheck },
  { id: 'catalog', title: '模型目录与宿主策略', run: catalogCheck },
  { id: 'roles', title: '角色解析试运行（9 角色）', run: rolesCheck },
  { id: 'presets', title: '委派预设 / Persona 通道', run: presetsCheck },
]
