/**
 * 宿主组合根（composition root）：装配 app 服务与 host 适配器、探测宿主能力并构造 API 依赖图。
 * 不做宿主面注册与生命周期管理（见 host/index.ts），便于 L7 apply 基准与职责边界清晰。
 */
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST_FLOOR } from '../shared/constants.js'
import { isAtLeast } from '../shared/semver.js'
import { normalizeSettings } from '../app/settings.js'
import type { Settings } from '../app/ports.js'
import { createPaths, type AppPaths } from '../app/paths.js'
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
import { ToolRestrictionController, hasToolsRestrict } from './workflow/tool-restriction.js'

export const PROMPT_PRESETS = ['poteto-agent', 'comment-sicko', 'pstack-readonly'] as const

export function errText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e)
}

/** 可选服务挂载：优先 ctx.inject（Cordis 可选子 fiber），无 inject 时退化为能力检查后直接挂接。 */
export function withService(
  ctx: unknown,
  services: string[],
  label: string,
  logger: { warn(m: string, f?: Record<string, unknown>): void },
  fn: (sub: unknown) => void,
): void {
  const c = ctx as { inject?: (deps: string[], cb: (sub: unknown) => void) => unknown }
  const run = (sub: unknown): void => {
    try {
      fn(sub)
    } catch (e) {
      logger.warn('wire.failed', { label, error: errText(e) })
    }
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

export function resolveDshHome(): string {
  for (const k of ['PSTACK_PLUS_HOME', 'DSH_HOME']) {
    const v = process.env[k]
    if (typeof v === 'string' && v.trim()) return resolve(v.trim())
  }
  return join(homedir(), '.dsh')
}

export function resolvePluginRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export interface HostRuntime {
  pluginRoot: string
  configWarnCount: number
  settings: Settings
  paths: AppPaths
  clock: SystemClock
  files: NodeFilePort
  probe: HostProbe
  obs: ObservabilityService
  skills: SkillCatalog
  catalog: ModelCatalogService
  roles: RoleService
  workflow: WorkflowService
  toolRestriction: ToolRestrictionController
  subagents: HostSubagentAdapter
  delegation: DelegationService
  scripts: ScriptService
  doctor: DoctorService
  api: PstackApi
  readOnlyReason: () => string | undefined
  ready: Promise<void>
}

export function assembleHostRuntime(ctx: unknown, rawConfig?: unknown): HostRuntime {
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
  for (const w of normalized.warnings) obs.warn('config.warning', { warning: w })

  const skills = new SkillCatalog({ files, logger: obs, distDir: join(pluginRoot, 'skills', 'dist'), settings: () => settings })
  const promptPort = createPromptPort(skills)
  const catalogPort = new HostCatalogAdapter(ctx)
  const catalog = new ModelCatalogService(catalogPort, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings: () => settings })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings: () => settings })
  const toolRestriction = new ToolRestrictionController({
    workflow,
    logger: obs,
    settings: () => settings,
    apiAvailable: () => hasToolsRestrict(ctx),
  })
  const subagents = new HostSubagentAdapter(ctx, promptPort, obs)
  void subagents.refreshPresetStatus(true).catch(() => undefined)
  const delegation = new DelegationService({
    subagents,
    roles,
    workflow,
    observability: obs,
    clock,
    logger: obs,
    settings: () => settings,
  })
  const scripts = new ScriptService({
    files,
    clock,
    paths,
    observability: obs,
    logger: obs,
    settings: () => settings,
    proc: new HostProcessPort(),
    baseEnv: () => process.env,
    pluginRoot,
    nodeBin: process.execPath,
    shPath: () => probe.whichSync('sh'),
    hasBinary: (n) => probe.whichSync(n as Parameters<HostProbe['whichSync']>[0]) !== undefined,
  })
  const doctor = new DoctorService({
    files,
    clock,
    paths,
    settings: () => settings,
    roles,
    catalog,
    skills,
    scripts,
    observability: obs,
    probe,
    toolRestriction: () => toolRestriction.snapshot(),
    storageStatus: () => workflow.storageStatus(),
    presetStatus: () => subagents.presetStatus(),
  })

  let hostMode: 'ok' | 'readonly' = 'ok'
  let hostReason: string | undefined
  const verCheck = probe.hostVersion === 'unknown' ? null : isAtLeast(probe.hostVersion, HOST_FLOOR)
  if (verCheck === false) {
    hostMode = 'readonly'
    hostReason = `宿主 ${probe.hostVersion} 低于最低要求 ${HOST_FLOOR}；插件只读降级`
  }
  const hostInfo = {
    version: probe.hostVersion,
    nodeVersion: process.version,
    get presetsRegistered(): string[] {
      return probe.presetsRegistered
    },
    get capabilities(): Record<string, boolean> {
      return { ...probe.capabilities }
    },
    get toolRestriction() {
      return toolRestriction.snapshot()
    },
    get storageBackend() {
      return workflow.storageStatus().backend
    },
    storage: paths.base,
    mode: hostMode,
    ...(hostReason ? { reason: hostReason } : {}),
  }
  const readOnlyReason = (): string | undefined =>
    hostMode === 'readonly' ? (hostReason ?? '宿主版本低于最低要求，插件处于只读降级模式') : undefined
  const api = new PstackApi({
    roles,
    catalog,
    skills,
    workflow,
    scripts,
    doctor,
    observability: obs,
    settings: () => settings,
    host: hostInfo,
    pluginRoot,
    presetStatus: () => subagents.presetStatus(),
  })

  const ready: Promise<void> = Promise.allSettled([obs.init(), skills.init(), scripts.init(), roles.load().catch(() => undefined)])
    .then(async () => {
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
    })
    .then(() => {
      probe.refreshCapabilities()
    })

  return {
    pluginRoot,
    configWarnCount: normalized.warnings.length,
    settings,
    paths,
    clock,
    files,
    probe,
    obs,
    skills,
    catalog,
    roles,
    workflow,
    toolRestriction,
    subagents,
    delegation,
    scripts,
    doctor,
    api,
    readOnlyReason,
    ready,
  }
}
