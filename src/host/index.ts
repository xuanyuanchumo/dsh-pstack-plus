/**
 * dsh-pstack-plus 宿主入口（Cordis 插件）：
 * 组合 app 服务与 host 适配器，按运行时能力探测结果逐个挂接可选宿主面（tools/commands/skills/systemPrompt/webServer），
 * 任一宿主面缺失或版本差异只降级不崩溃；资源统一经 ctx.effect 注册并在插件卸载/热重载时清理。
 */
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_BASE, HOST_FLOOR, PLUGIN_ID, PLUGIN_VERSION } from '../shared/constants.js'
import { isAtLeast } from '../shared/semver.js'
import { normalizeSettings } from '../app/settings.js'
import { createPaths } from '../app/paths.js'
import { ObservabilityService } from '../app/observability.js'
import { SkillCatalog } from '../app/skill-catalog.js'
import { ModelCatalogService } from '../app/model-catalog.js'
import { RoleService } from '../app/role-service.js'
import { WorkflowService } from '../app/workflow-service.js'
import { ScriptService } from '../app/script-service.js'
import { DelegationService } from '../app/delegation-service.js'
import { DoctorService } from '../app/doctor-service.js'
import { PstackApi } from '../app/api-handler.js'
import { NodeFilePort } from './adapters/node-files.js'
import { SystemClock } from './adapters/clock.js'
import { HostCatalogAdapter } from './adapters/llm.js'
import { createPromptPort } from './adapters/prompt.js'
import { HostSubagentAdapter } from './adapters/subagent.js'
import { HostProcessPort } from './adapters/process.js'
import { HostProbe } from './compat/probe.js'
import { getService } from './exec-utils.js'
import { registerEffect } from './effect.js'
import { registerAllTools, TOOL_NAMES } from './tools/index.js'
import { registerCommands } from './commands/index.js'
import { registerSkillsProvider } from './skills/provider.js'
import { registerPromptContext, registerReminderEvents, registerWorkflowPreload } from './workflow/reminder-hook.js'
import { ToolRestrictionController, hasToolsRestrict, registerToolRestrictionHooks } from './workflow/tool-restriction.js'
import { mountWebApi } from './api/mount.js'
import type { HostToolService } from './adapters/types.js'

export const name = PLUGIN_ID
export { PLUGIN_ID, PLUGIN_VERSION }

const PROMPT_PRESETS = ['poteto-agent', 'comment-sicko', 'pstack-readonly'] as const

function errText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e)
}

function resolveDshHome(): string {
  for (const k of ['PSTACK_PLUS_HOME', 'DSH_HOME']) {
    const v = process.env[k]
    if (typeof v === 'string' && v.trim()) return resolve(v.trim())
  }
  return join(homedir(), '.dsh')
}

function resolvePluginRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

/** 可选服务挂载：优先 ctx.inject（Cordis 可选子 fiber），无 inject 时退化为能力检查后直接挂接。 */
function withService(ctx: unknown, services: string[], label: string, logger: { warn(m: string, f?: Record<string, unknown>): void }, fn: (sub: unknown) => void): void {
  const c = ctx as { inject?: (deps: string[], cb: (sub: unknown) => void) => unknown }
  const run = (sub: unknown): void => {
    try { fn(sub) } catch (e) { logger.warn('wire.failed', { label, error: errText(e) }) }
  }
  if (typeof c.inject === 'function') {
    try {
      c.inject(services, run)
      return
    } catch (e) {
      logger.warn('wire.inject_failed', { label, error: errText(e) })
    }
  }
  if (services.every((n) => getService(ctx, n) !== undefined)) run(ctx)
}

export function apply(ctx: unknown, rawConfig?: unknown): void {
  let logger: ObservabilityService | undefined
  try {
    const pluginRoot = resolvePluginRoot()
    const normalized = normalizeSettings(rawConfig)
    const settings = normalized.settings
    const dshHome = resolveDshHome()
    const paths = createPaths(dshHome)
    const clock = new SystemClock()
    const files = new NodeFilePort()
    const probe = new HostProbe(ctx)
    probe.configValid = normalized.warnings.length === 0
    probe.presetsRegistered = [...PROMPT_PRESETS]
    probe.refreshCapabilities()

    const obs = new ObservabilityService({ files, clock, paths, settings: () => settings, hostVersion: probe.hostVersion })
    logger = obs
    for (const w of normalized.warnings) obs.warn('config.warning', { warning: w })

    const skills = new SkillCatalog({ files, logger: obs, distDir: join(pluginRoot, 'skills', 'dist'), settings: () => settings })
    const promptPort = createPromptPort(skills)
    const catalogPort = new HostCatalogAdapter(ctx)
    const catalog = new ModelCatalogService(catalogPort, clock, obs)
    const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings: () => settings })
    const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings: () => settings })
    const toolRestriction = new ToolRestrictionController({
      workflow, logger: obs, settings: () => settings, apiAvailable: () => hasToolsRestrict(ctx),
    })
    const subagents = new HostSubagentAdapter(ctx, promptPort, obs)
    const delegation = new DelegationService({ subagents, roles, workflow, observability: obs, clock, logger: obs, settings: () => settings })
    const scripts = new ScriptService({
      files, clock, paths, observability: obs, logger: obs, settings: () => settings,
      proc: new HostProcessPort(), baseEnv: () => process.env, pluginRoot, nodeBin: process.execPath,
      shPath: () => probe.whichSync('sh'), hasBinary: (n) => probe.whichSync(n as Parameters<HostProbe['whichSync']>[0]) !== undefined,
    })
    const doctor = new DoctorService({
      files, clock, paths, settings: () => settings, roles, catalog, skills, scripts, observability: obs, probe,
      toolRestriction: () => toolRestriction.snapshot(),
    })

    let hostMode: 'ok' | 'readonly' = 'ok'
    let hostReason: string | undefined
    const verCheck = probe.hostVersion === 'unknown' ? null : isAtLeast(probe.hostVersion, HOST_FLOOR)
    if (verCheck === false) {
      hostMode = 'readonly'
      hostReason = `宿主 ${probe.hostVersion} 低于最低要求 ${HOST_FLOOR}；插件只读降级`
    }
    const hostInfo = {
      version: probe.hostVersion, nodeVersion: process.version,
      get presetsRegistered(): string[] { return probe.presetsRegistered },
      get capabilities(): Record<string, boolean> { return { ...probe.capabilities } },
      get toolRestriction() { return toolRestriction.snapshot() },
      storage: paths.base, mode: hostMode, ...(hostReason ? { reason: hostReason } : {}),
    }
    const readOnlyReason = (): string | undefined => (hostMode === 'readonly' ? hostReason ?? '宿主版本低于最低要求，插件处于只读降级模式' : undefined)
    const api = new PstackApi({
      roles, catalog, skills, workflow, scripts, doctor, observability: obs, settings: () => settings, host: hostInfo, pluginRoot,
    })

    const ready: Promise<void> = Promise.allSettled([
      obs.init(),
      skills.init(),
      scripts.init(),
      roles.load().catch(() => undefined),
    ]).then(async () => {
      const [cs, pa, pm] = await Promise.all([
        skills.readAgentPersona('comment-sicko').catch(() => null),
        skills.readAgentPersona('poteto-agent').catch(() => null),
        skills.readSkillPrompt('poteto-mode').catch(() => null),
      ])
      const loaded: string[] = []
      if (pm) loaded.push('poteto-mode')
      if (pa) loaded.push('poteto-agent')
      if (cs) loaded.push('comment-sicko')
      loaded.push('pstack-readonly')
      probe.presetsRegistered = loaded
      probe.setCapability('personaPrompts', loaded.length >= 2)
    }).then(() => { probe.refreshCapabilities() })

    const disposers: (() => void)[] = []
    let disposed = false

    // 1) 事件与提示词通道（不依赖可选服务；Cordis ctx.on 与 ctx.effect 自行管理生命周期）
    try {
      disposers.push(registerWorkflowPreload(ctx, { workflow, logger: obs }))
      disposers.push(registerReminderEvents(ctx, { workflow, logger: obs, settingsEnabled: () => settings.workflow.enabled }))
      disposers.push(registerToolRestrictionHooks(ctx, toolRestriction, workflow))
    } catch (e) { obs.warn('wire.reminder_events_failed', { error: errText(e) }) }

    withService(ctx, ['systemPrompt'], 'systemPrompt', obs, (sub) => {
      probe.refreshCapabilities()
      disposers.push(registerPromptContext(sub, { workflow, logger: obs }))
    })

    // 2) 工具
    withService(ctx, ['tools'], 'tools', obs, (sub) => {
      probe.refreshCapabilities()
      const tools = getService<HostToolService>(sub, 'tools')
      const n = registerAllTools({
        tools, ctx: sub, roles, catalog, delegation, workflow, scripts, settings: () => settings,
        readOnlyReason, onError: (name) => obs.warn('tools.register_failed', { name }),
      })
      if (n > 0) obs.info('tools.registered', { count: n, names: [...TOOL_NAMES] })
      else obs.warn('tools.none_registered', {})
    })

    // 3) 斜杠命令
    withService(ctx, ['commands'], 'commands', obs, (sub) => {
      probe.refreshCapabilities()
      disposers.push(registerCommands(sub, { roles, workflow, doctor, delegation, scripts, catalog, settings: () => settings, readOnlyReason }))
    })

    // 4) 技能提供器（等 manifest 初始化完成）
    withService(ctx, ['skills'], 'skills', obs, (sub) => {
      probe.refreshCapabilities()
      const h = registerSkillsProvider(sub, skills, obs, ready)
      probe.skillsProviderRegistered = h.registered
      disposers.push(h.dispose)
      if (h.registered) obs.info('skills.provider_registered', { provider: PLUGIN_ID })
    })

    // 5) 本地 Web API（供客户端面板调用；仅 ui.enabled 时注册）
    if (settings.uiEnabled) {
      withService(ctx, ['webServer'], 'webServer', obs, (sub) => {
        probe.refreshCapabilities()
        const stop = mountWebApi(sub, {
          api, clock, logger: obs, settings: () => settings,
          onMounted: (m) => { probe.webApiMounted = m },
          rateLimit: { capacity: 40, refillPerSecond: 20 }, maxBodyBytes: 64 * 1024, readOnlyReason,
        })
        disposers.push(stop)
      })
    }

    let shutdown: Promise<void> | null = null
    const doShutdown = (): Promise<void> => {
      if (shutdown) return shutdown
      disposed = true
      for (const d of disposers.splice(0)) { try { d() } catch { /* ignore */ } }
      shutdown = (async () => {
        await Promise.allSettled([
          obs.flush(),
          scripts.dispose(),
          delegation.dispose(),
        ])
      })().catch(() => undefined).then(() => {
        try { logger?.info('plugin.disposed', {}) } catch { /* ignore */ }
      })
      return shutdown
    }
    registerEffect(ctx, () => () => { void doShutdown() }, 'pstack: lifecycle')

    void ready.then(() => { if (!disposed) obs.info('plugin.activated', { version: PLUGIN_VERSION, host: probe.hostVersion, apiBase: API_BASE, tools: TOOL_NAMES.length }) })
    obs.info('plugin.bootstrap', { version: PLUGIN_VERSION, pluginRoot, home: paths.home, warnings: normalized.warnings.length })
  } catch (e) {
    // 启动阶段任何异常都不得拖垮宿主：记录到控制台并静默降级
    try { logger?.error('plugin.bootstrap_failed', { error: errText(e) }) } catch { /* ignore */ }
    try { console.error(`[${PLUGIN_ID}] bootstrap failed: ${errText(e)}`) } catch { /* ignore */ }
  }
}

export default { name, apply }