/**
 * 工作流提醒的宿主通道适配（0.3.0-rc.5）：
 * - `agent/created`：预加载会话工作流状态，确保首次 systemPrompt 装配前内存态就绪；
 * - `systemPrompt.context`：同步根据当前会话时间线（最新 turn/start 与最近 usage）推进检查点并读取提醒文本，
 *   因宿主在 pre-step 之前装配系统提示，提醒可在当前步骤生效，不会滞后一步或跨轮残留；
 * - `agent/pre-step`：每步执行后调用 WorkflowService.applyStep（无 session 时间线时的回退路径）；不修改宿主消息数组；
 * - `session/event`（compaction/end）：通知 WorkflowService.onCompact 重新计数
 */
import type { HostSystemPromptService } from '../adapters/types.js'
import type { LoggerPort } from '../../app/ports.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import { getService, isRec } from '../exec-utils.js'
import { registerEffect, toDisposer } from '../effect.js'

const CONTEXT_NAME = 'pstack-plus:workflow'
const CONTEXT_ORDER = 850

export interface ReminderHookDeps {
  workflow: WorkflowService
  logger: LoggerPort
  settingsEnabled: () => boolean
}

/** 注册 `agent/created` 预加载（同步 context 入口要求状态已缓存）；返回清理器。 */
export function registerWorkflowPreload(ctx: unknown, deps: { workflow: WorkflowService; logger: LoggerPort }): () => void {
  const on = (ctx as { on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown } | undefined)?.on
  if (typeof on !== 'function') return () => {}
  const off = registerEffect(
    ctx,
    () => {
      const r = on.call(ctx, 'agent/created', async (...args: unknown[]) => {
        try {
          const payload = args[0] as Record<string, unknown> | undefined
          const sid = extractSessionId(payload?.agent)
          if (sid) await deps.workflow.load(sid)
        } catch (e) {
          deps.logger.warn('workflow.preload_failed', { error: e instanceof Error ? e.message : String(e) })
        }
      })
      return r
    },
    'pstack: agent/created preload',
  )
  return off === undefined ? () => {} : toDisposer(off)
}

/** 注册事件监听（pre-step + session/event）；返回清理器。 */
export function registerReminderEvents(ctx: unknown, deps: ReminderHookDeps): () => void {
  const disposers: (() => void)[] = []
  const on = (ctx as { on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown } | undefined)?.on
  if (typeof on !== 'function') return () => {}
  const offPre = registerEffect(
    ctx,
    () => {
      const r = on.call(ctx, 'agent/pre-step', async (...args: unknown[]) => {
        const payload = args[0] as Record<string, unknown> | undefined
        const next = args[1] as (() => unknown) | undefined
        const decision = typeof next === 'function' ? await next() : undefined
        if (isRec(decision) && decision.kind === 'reject') return decision
        if (!deps.settingsEnabled()) return decision
        try {
          const agent = payload?.agent as Record<string, unknown> | undefined
          const sid = extractSessionId(agent)
          const turn = typeof payload?.turn === 'number' ? payload.turn : undefined
          const step = typeof payload?.step === 'number' ? payload.step : undefined
          if (sid && turn !== undefined && step !== undefined) {
            const usage = readContextUsage(agent)
            await deps.workflow.applyStep(sid, { turn, step, ...usage })
          }
        } catch (e) {
          deps.logger.warn('workflow.pre_step_failed', { error: e instanceof Error ? e.message : String(e) })
        }
        return decision
      })
      return r
    },
    'pstack: agent/pre-step',
  )
  if (offPre !== undefined) disposers.push(toDisposer(offPre))

  const offCompact = registerEffect(
    ctx,
    () => {
      const r = on.call(ctx, 'session/event', (...args: unknown[]) => {
        try {
          const session = args[0] as Record<string, unknown> | undefined
          const event = args[1] as Record<string, unknown> | undefined
          if (event?.type === 'compaction/end') {
            const data = event.data as Record<string, unknown> | undefined
            if (data && data.error) return
            const sid = extractSessionId(session) ?? (typeof session?.id === 'string' ? session.id : undefined)
            if (sid) void deps.workflow.onCompact(sid).catch((e) => deps.logger.warn('workflow.compact_hook_failed', { error: String(e) }))
          }
        } catch (e) {
          deps.logger.warn('workflow.session_event_failed', { error: String(e) })
        }
      })
      return r
    },
    'pstack: session/event',
  )
  if (offCompact !== undefined) disposers.push(toDisposer(offCompact))

  return () => {
    for (const d of disposers) d()
  }
}

/** 注册 systemPrompt.context 贡献（同步推进/读取检查点）；返回清理器。 */
export function registerPromptContext(ctx: unknown, deps: { workflow: WorkflowService; logger: LoggerPort }): () => void {
  const sp = getService<HostSystemPromptService>(ctx, 'systemPrompt')
  if (!sp || typeof sp.context !== 'function') return () => {}
  const off = registerEffect(
    ctx,
    () => {
      const r = sp.context({
        name: CONTEXT_NAME,
        order: CONTEXT_ORDER,
        interpolate: false,
        required: true,
        text: (context: unknown): string => {
          try {
            const session = isRec(context) ? (context.session as Record<string, unknown> | undefined) : undefined
            const sid = extractSessionId(session)
            if (!sid) return ''
            const timeline = readSessionTimeline(session)
            if (timeline.turn === undefined) return deps.workflow.renderContext(sid)
            return (
              deps.workflow.contextForStep(sid, {
                turn: timeline.turn,
                ...(timeline.usedTokens !== undefined ? { usedTokens: timeline.usedTokens } : {}),
                ...(timeline.contextWindow !== undefined ? { contextWindow: timeline.contextWindow } : {}),
              }).text ?? ''
            )
          } catch {
            return ''
          }
        },
      })
      return r
    },
    'pstack: systemPrompt.context',
  )
  return toDisposer(off)
}

export interface SessionTimelineInfo {
  turn?: number
  usedTokens?: number
  contextWindow?: number
}

/**
 * 从宿主 Session 只读推导当前 turn 与上下文占用：
 * - turn：最近一个 `turn/start` 事件；
 * - 占用：最近一次成功压缩之后的最后 assistant/message usage（TokenUsage 各计数互斥：
 *   未缓存输入 + 缓存读 + 缓存写 + 输出）与 requestContext().contextWindow。
 * 找不到/形状不符时返回空字段，由 domain 仅按轮次阈值判断。
 */
export function readSessionTimeline(session: unknown): SessionTimelineInfo {
  try {
    if (!isRec(session)) return {}
    const rc = typeof session.requestContext === 'function' ? session.requestContext() : undefined
    const contextWindow =
      isRec(rc) && typeof rc.contextWindow === 'number' && Number.isFinite(rc.contextWindow) && rc.contextWindow > 0
        ? Math.floor(rc.contextWindow)
        : undefined
    const events =
      typeof session.snapshotEvents === 'function'
        ? session.snapshotEvents()
        : typeof session.ownEvents === 'function'
          ? session.ownEvents()
          : undefined
    let usedTokens: number | undefined
    let turn: number | undefined
    let usageResolved = false
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i] as Record<string, unknown> | undefined
        if (!isRec(ev)) continue
        if (turn === undefined && ev.type === 'turn/start') {
          const t = isRec(ev.data) ? ev.data.turn : undefined
          if (typeof t === 'number' && Number.isFinite(t) && t > 0) turn = Math.floor(t)
        }
        if (!usageResolved) {
          if (ev.type === 'compaction/end') {
            // 成功压缩后旧 usage 失效，等待下一次响应；失败压缩不打断统计。
            if (!(isRec(ev.data) && ev.data.error)) usageResolved = true
          } else if (ev.type === 'assistant/message') {
            const u = isRec(ev.data) ? (ev.data.usage as Record<string, unknown> | undefined) : undefined
            if (isRec(u)) {
              if (typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) && u.totalTokens > 0) {
                usedTokens = Math.floor(u.totalTokens)
                usageResolved = true
              } else if (typeof u.inputTokens === 'number' && typeof u.outputTokens === 'number') {
                const sum = [u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.outputTokens]
                  .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
                  .reduce((a, b) => a + b, 0)
                if (sum > 0) {
                  usedTokens = Math.floor(sum)
                  usageResolved = true
                }
              }
            }
          }
        }
        if (turn !== undefined && usageResolved) break
      }
    }
    return {
      ...(turn !== undefined ? { turn } : {}),
      ...(usedTokens !== undefined ? { usedTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
  } catch {
    return {}
  }
}

export function readContextUsage(agent: unknown): { usedTokens?: number; contextWindow?: number } {
  const session = isRec(agent) ? agent.session : undefined
  const t = readSessionTimeline(session)
  return {
    ...(t.usedTokens !== undefined ? { usedTokens: t.usedTokens } : {}),
    ...(t.contextWindow !== undefined ? { contextWindow: t.contextWindow } : {}),
  }
}

function extractSessionId(obj: unknown): string | undefined {
  if (!isRec(obj)) return undefined
  const session = obj.session as Record<string, unknown> | undefined
  const candidates: unknown[] = [obj.id, session?.id, obj.sessionId]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c
  return undefined
}
