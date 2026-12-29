/**
 * FR-MODE-04 原生工具收拢控制器（宿主作用域生命周期）：
 * - 通过 `agent/created` 等待会话工作流状态加载，在首个 pre-step/ToolStep.capture 之前应用 `agent.ctx.tools.restrict({ deny })`；
 * - 模式切换（workflow.onModeChange）即时收拢/解除；`agent/disposed` 与插件卸载释放精确 disposer；
 * - 宿主缺少 restrict 或作用域上下文时 fail-soft，状态如实报告 restricted/unsupported/failed，不虚报强制隔离。
 */
import type { Settings } from '../../app/ports.js'
import type { LoggerPort } from '../../app/ports.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import { getService, isRec } from '../exec-utils.js'
import { registerEffect, toDisposer } from '../effect.js'

/** 宿主原生直接委派工具名；deny 接受尚未出现的名字，可预先屏蔽。不包含保留名 run_code。 */
export const NATIVE_DELEGATE_TOOL_NAMES = ['subagent', 'subagent_fork'] as const

export type ToolRestrictionState = 'off' | 'restricted' | 'unsupported' | 'failed'

interface TrackedAgent {
  agent: Record<string, unknown>
  sid: string
  state: ToolRestrictionState
  dispose?: () => void
  error?: string
}

export interface ToolRestrictionSnapshot {
  apiAvailable: boolean
  enabled: boolean
  agents: number
  restricted: number
  unsupported: number
  failed: number
  deniedTools: string[]
}

export interface ToolRestrictionDeps {
  workflow: WorkflowService
  logger: LoggerPort
  settings: () => Settings
  /** 由能力探针提供的动态判定（根 ctx.tools.restrict 是否存在）。 */
  apiAvailable: () => boolean
}

export class ToolRestrictionController {
  private readonly tracked = new Map<object, TrackedAgent>()
  private readonly bySession = new Map<string, Set<object>>()
  private disposed = false

  constructor(private readonly deps: ToolRestrictionDeps) {}

  private enabled(): boolean {
    const w = this.deps.settings().workflow
    return w.enabled && w.restrictNativeTools
  }

  private track(sid: string, agent: Record<string, unknown>): TrackedAgent {
    const existing = this.tracked.get(agent)
    if (existing) return existing
    const rec: TrackedAgent = { agent, sid, state: 'off' }
    this.tracked.set(agent, rec)
    let set = this.bySession.get(sid)
    if (!set) {
      set = new Set()
      this.bySession.set(sid, set)
    }
    set.add(agent)
    return rec
  }

  private untrack(agent: Record<string, unknown>): void {
    const rec = this.tracked.get(agent)
    if (!rec) return
    this.lift(rec)
    this.tracked.delete(agent)
    const set = this.bySession.get(rec.sid)
    if (set) {
      set.delete(agent)
      if (set.size === 0) this.bySession.delete(rec.sid)
    }
  }

  private lift(rec: TrackedAgent): void {
    const d = rec.dispose
    rec.dispose = undefined
    if (d) {
      try {
        d()
      } catch {
        /* 已随 agent 作用域回收 */
      }
    }
  }

  /** 对单个已跟踪 agent 应用收拢（幂等；失败/缺失如实记状态）。 */
  apply(agent: Record<string, unknown>): ToolRestrictionState {
    const rec = this.tracked.get(agent)
    if (!rec || this.disposed) return rec?.state ?? 'off'
    if (!this.enabled()) {
      this.lift(rec)
      rec.state = 'off'
      rec.error = undefined
      return 'off'
    }
    if (rec.state === 'restricted' && rec.dispose) return 'restricted'
    let toolsObj: Record<string, unknown> | undefined
    let restrictFn: unknown
    try {
      const ctx = rec.agent.ctx
      toolsObj = isRec(ctx) ? (ctx.tools as Record<string, unknown> | undefined) : undefined
      restrictFn = toolsObj?.restrict
    } catch {
      restrictFn = undefined
    }
    if (!toolsObj || typeof restrictFn !== 'function') {
      rec.state = 'unsupported'
      rec.error = 'agent.ctx.tools.restrict unavailable'
      return 'unsupported'
    }
    try {
      const deny = [...NATIVE_DELEGATE_TOOL_NAMES]
      const handle = (restrictFn as (this: Record<string, unknown>, filter: { deny: string[] }) => unknown).call(toolsObj, { deny })
      rec.dispose = toDisposer(handle)
      rec.state = 'restricted'
      rec.error = undefined
    } catch (e) {
      rec.state = 'failed'
      rec.error = e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200)
      this.deps.logger.warn('workflow.tool_restrict_failed', { sessionId: rec.sid, error: rec.error })
    }
    return rec.state
  }

  private release(rec: TrackedAgent, nextState: ToolRestrictionState = 'off'): void {
    this.lift(rec)
    rec.state = nextState
  }

  /** 模式关闭：解除该会话所有 agent 的收拢但保留跟踪记录，便于再次开启即时生效。 */
  releaseSession(sid: string, nextState: ToolRestrictionState = 'off'): void {
    const set = this.bySession.get(sid)
    if (!set) return
    for (const agent of set) {
      const rec = this.tracked.get(agent)
      if (rec) this.release(rec, nextState)
    }
  }

  /** 模式开启：对该会话所有已跟踪 agent 同步应用。 */
  syncSession(sid: string, mode: 'on' | 'off'): void {
    if (mode === 'off') {
      this.releaseSession(sid)
      return
    }
    const set = this.bySession.get(sid)
    if (!set) return
    for (const agent of set) {
      const rec = this.tracked.get(agent)
      if (rec) this.apply(rec.agent)
    }
  }

  /** `agent/created`：预加载工作流状态（同时供 systemPrompt.context 同步读取），再按模式应用收拢。 */
  async onAgentCreated(agent: unknown): Promise<void> {
    try {
      if (this.disposed || !isRec(agent)) return
      const sid = extractAgentSessionId(agent)
      if (!sid) return
      this.track(sid, agent)
      const state = await this.deps.workflow.load(sid)
      if (this.disposed) return
      if (state.mode === 'on' && this.enabled()) this.apply(agent)
    } catch (e) {
      this.deps.logger.warn('workflow.agent_created_failed', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  onAgentDisposed(agent: unknown): void {
    if (isRec(agent)) this.untrack(agent)
  }

  /** 插件卸载：解除全部收拢并清空跟踪。 */
  dispose(): void {
    this.disposed = true
    for (const rec of this.tracked.values()) this.lift(rec)
    this.tracked.clear()
    this.bySession.clear()
  }

  snapshot(): ToolRestrictionSnapshot {
    let restricted = 0
    let unsupported = 0
    let failed = 0
    for (const rec of this.tracked.values()) {
      if (rec.state === 'restricted') restricted += 1
      else if (rec.state === 'unsupported') unsupported += 1
      else if (rec.state === 'failed') failed += 1
    }
    return {
      apiAvailable: this.deps.apiAvailable(),
      enabled: this.enabled(),
      agents: this.tracked.size,
      restricted,
      unsupported,
      failed,
      deniedTools: [...NATIVE_DELEGATE_TOOL_NAMES],
    }
  }
}

function extractAgentSessionId(agent: Record<string, unknown>): string | undefined {
  const session = isRec(agent.session) ? agent.session : undefined
  const id = session?.id ?? agent.sessionId
  return typeof id === 'string' && id.trim() ? id.trim() : undefined
}

/** 注册 agent 生命周期与模式联动监听（经 ctx.effect 管理）；返回组合清理器。 */
export function registerToolRestrictionHooks(ctx: unknown, controller: ToolRestrictionController, workflow: WorkflowService): () => void {
  const disposers: (() => void)[] = []
  const on = (ctx as { on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown } | undefined)?.on
  if (typeof on === 'function') {
    const offCreated = registerEffect(
      ctx,
      () =>
        on.call(ctx, 'agent/created', (...args: unknown[]) => {
          const payload = args[0] as Record<string, unknown> | undefined
          return controller.onAgentCreated(payload?.agent)
        }),
      'pstack: agent/created tool restriction',
    )
    if (offCreated !== undefined) disposers.push(toDisposer(offCreated))
    const offDisposed = registerEffect(
      ctx,
      () =>
        on.call(ctx, 'agent/disposed', (...args: unknown[]) => {
          const payload = args[0] as Record<string, unknown> | undefined
          controller.onAgentDisposed(payload?.agent)
        }),
      'pstack: agent/disposed tool restriction',
    )
    if (offDisposed !== undefined) disposers.push(toDisposer(offDisposed))
  }
  const offMode = workflow.onModeChange((sid, mode) => {
    controller.syncSession(sid, mode)
  })
  disposers.push(offMode)
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]()
      } catch {
        /* ignore */
      }
    }
    controller.dispose()
  }
}

/** 根 ctx 是否暴露 tools.restrict API（真正作用域能力由每个 agent.ctx 运行时判定）。 */
export function hasToolsRestrict(ctx: unknown): boolean {
  try {
    const tools = getService<Record<string, unknown>>(ctx, 'tools')
    return !!tools && typeof tools.restrict === 'function'
  } catch {
    return false
  }
}
