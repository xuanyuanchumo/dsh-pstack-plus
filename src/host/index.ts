/**
 * dsh-pstack-plus 宿主入口（Cordis 插件）：
 * 组合根见 host/assembly.ts；本文件负责按运行时能力探测结果逐个挂接可选宿主面
 * （tools/commands/skills/systemPrompt/webServer/Remote），任一宿主面缺失或版本差异只降级不崩溃；
 * 资源统一经 ctx.effect 注册并在插件卸载/热重载时清理。
 */
import { API_BASE, PLUGIN_ID, PLUGIN_VERSION } from '../shared/constants.js'
import type { ObservabilityService } from '../app/observability.js'
import { getService } from './exec-utils.js'
import { registerEffect } from './effect.js'
import { registerAllTools, TOOL_NAMES } from './tools/index.js'
import { registerCommands } from './commands/index.js'
import { registerSkillsProvider } from './skills/provider.js'
import { registerPromptContext, registerReminderEvents, registerWorkflowPreload } from './workflow/reminder-hook.js'
import { registerToolRestrictionHooks } from './workflow/tool-restriction.js'
import { mountWebApi } from './api/mount.js'
import { installRemoteService } from './remote-service.js'
import { createStorageDomainPort, WORKFLOW_DOMAIN_NAME } from './storage/session-domain.js'
import type { SessionDomainHandle } from '../app/ports.js'
import type { HostToolService } from './adapters/types.js'
import { assembleHostRuntime, errText, withService } from './assembly.js'

export const name = PLUGIN_ID
export { PLUGIN_ID, PLUGIN_VERSION }

export function apply(ctx: unknown, rawConfig?: unknown): void {
  let logger: ObservabilityService | undefined
  try {
    const rt = assembleHostRuntime(ctx, rawConfig)
    const {
      pluginRoot,
      configWarnCount,
      settings,
      paths,
      clock,
      probe,
      obs,
      skills,
      catalog,
      roles,
      workflow,
      toolRestriction,
      delegation,
      scripts,
      doctor,
      api,
      readOnlyReason,
      ready,
    } = rt
    logger = obs
    const disposers: (() => void)[] = []
    let disposed = false

    // 1) 事件与提示词通道（不依赖可选服务；Cordis ctx.on 与 ctx.effect 自行管理生命周期）
    try {
      disposers.push(registerWorkflowPreload(ctx, { workflow, logger: obs }))
      disposers.push(registerReminderEvents(ctx, { workflow, logger: obs, settingsEnabled: () => settings.workflow.enabled }))
      disposers.push(registerToolRestrictionHooks(ctx, toolRestriction, workflow))
    } catch (e) {
      obs.warn('wire.reminder_events_failed', { error: errText(e) })
    }

    withService(ctx, ['systemPrompt'], 'systemPrompt', obs, (sub) => {
      probe.refreshCapabilities()
      disposers.push(registerPromptContext(sub, { workflow, logger: obs }))
    })

    // 1.5) 会话状态域存储（可选；缺失或失败自动保持文件侧车）
    let domainHandle: SessionDomainHandle | null = null
    let domainGeneration = 0
    withService(ctx, ['storageDomain'], 'storageDomain', obs, (sub) => {
      probe.refreshCapabilities()
      const port = createStorageDomainPort(sub)
      if (!port) return
      const gen = ++domainGeneration
      registerEffect(
        sub,
        () => () => {
          domainGeneration += 1
          domainHandle = null
          void workflow.detachSessionDomain().catch(() => undefined)
        },
        'pstack: storage domain',
      )
      void port
        .open()
        .then((handle) => {
          if (disposed || gen !== domainGeneration) {
            void handle.close().catch(() => undefined)
            return
          }
          const previous = domainHandle
          domainHandle = handle
          workflow.attachSessionDomain(handle)
          if (previous) void previous.close().catch(() => undefined)
          obs.info('storage.domain_opened', { domain: WORKFLOW_DOMAIN_NAME })
        })
        .catch((e: unknown) => {
          obs.warn('storage.domain_open_failed', { error: errText(e) })
        })
    })

    // 2) 工具
    withService(ctx, ['tools'], 'tools', obs, (sub) => {
      probe.refreshCapabilities()
      const tools = getService<HostToolService>(sub, 'tools')
      const n = registerAllTools({
        tools,
        ctx: sub,
        roles,
        catalog,
        delegation,
        workflow,
        scripts,
        settings: () => settings,
        readOnlyReason,
        onError: (name) => obs.warn('tools.register_failed', { name }),
      })
      if (n > 0) obs.info('tools.registered', { count: n, names: [...TOOL_NAMES] })
      else obs.warn('tools.none_registered', {})
    })

    // 3) 斜杠命令
    withService(ctx, ['commands'], 'commands', obs, (sub) => {
      probe.refreshCapabilities()
      disposers.push(
        registerCommands(sub, { roles, workflow, doctor, delegation, scripts, catalog, settings: () => settings, readOnlyReason }),
      )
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
          api,
          clock,
          logger: obs,
          settings: () => settings,
          onMounted: (m) => {
            probe.webApiMounted = m
          },
          rateLimit: { capacity: 40, refillPerSecond: 20 },
          maxBodyBytes: 64 * 1024,
          readOnlyReason,
        })
        disposers.push(stop)
      })
    }

    // 6) Typert Remote 数据通道（原生优先，本地 HTTP 保留为降级）
    if (settings.uiEnabled) {
      const remote = installRemoteService(ctx, api, {
        isEnabled: () => settings.uiEnabled,
        readOnlyReason,
        clock,
        log: (level, event, data) => {
          if (level === 'warn') obs.warn(event, data)
        },
      })
      if (remote) {
        disposers.push(remote.dispose)
        probe.setCapability('typertRemote', true)
        obs.info('remote.service_registered', { serviceKey: remote.serviceKey, namespace: remote.namespace })
      } else {
        obs.warn('remote.unavailable', { hint: '宿主未提供 ctx.reflect.provide，客户端将使用本地 HTTP 通道' })
      }
    }

    let shutdown: Promise<void> | null = null
    const doShutdown = (): Promise<void> => {
      if (shutdown) return shutdown
      disposed = true
      for (const d of disposers.splice(0)) {
        try {
          d()
        } catch {
          /* ignore */
        }
      }
      shutdown = (async () => {
        await Promise.allSettled([obs.flush(), workflow.dispose(), scripts.dispose(), delegation.dispose()])
      })()
        .catch(() => undefined)
        .then(() => {
          try {
            logger?.info('plugin.disposed', {})
          } catch {
            /* ignore */
          }
        })
      return shutdown
    }
    registerEffect(
      ctx,
      () => () => {
        void doShutdown()
      },
      'pstack: lifecycle',
    )

    void ready.then(() => {
      if (!disposed)
        obs.info('plugin.activated', { version: PLUGIN_VERSION, host: probe.hostVersion, apiBase: API_BASE, tools: TOOL_NAMES.length })
    })
    obs.info('plugin.bootstrap', { version: PLUGIN_VERSION, pluginRoot, home: paths.home, warnings: configWarnCount })
  } catch (e) {
    // 启动阶段任何异常都不得拖垮宿主：记录到控制台并静默降级
    try {
      logger?.error('plugin.bootstrap_failed', { error: errText(e) })
    } catch {
      /* ignore */
    }
    try {
      console.error(`[${PLUGIN_ID}] bootstrap failed: ${errText(e)}`)
    } catch {
      /* ignore */
    }
  }
}

export default { name, apply }
