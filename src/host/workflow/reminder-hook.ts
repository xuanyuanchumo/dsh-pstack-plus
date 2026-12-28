/**
 * 工作流提醒的宿主通道适配（0.3.0-rc.5）：
 * - `agent/pre-step`：每步执行后调用 WorkflowService.applyStep（turn/step 仅此事件提供）；不修改宿主消息数组
 * - `systemPrompt.context`：同步读取 WorkflowService.renderContext(sessionId)，宿主自动生成/去重/持久化 runtime-context 快照，压缩后自动重注入
 * - `session/event`（compaction/end）：通知 WorkflowService.onCompact 重新计数
 */
import type { HostSystemPromptService } from '../adapters/types.js'
import type { LoggerPort } from '../../app/ports.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import { getService, isRec } from '../exec-utils.js'
import { registerEffect, toDisposer } from '../effect.js'

const CONTEXT_NAME = 'pstack-plus:workflow'
const CONTEXT_ORDER = 850

export interface ReminderHookDeps { workflow: WorkflowService; logger: LoggerPort; settingsEnabled: () => boolean }

/** 注册事件监听（pre-step + session/event）；返回清理器。 */
export function registerReminderEvents(ctx: unknown, deps: ReminderHookDeps): () => void {
  const disposers: (() => void)[] = []
  const on = (ctx as { on?: (event: string, listener: (...args: unknown[]) => unknown) => unknown } | undefined)?.on
  if (typeof on !== 'function') return () => {}
  const offPre = registerEffect(ctx, () => {
    const r = on.call(ctx, 'agent/pre-step', async (...args: unknown[]) => {
      const payload = args[0] as Record<string, unknown> | undefined
      const next = args[1] as ((() => unknown) | undefined)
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
  }, 'pstack: agent/pre-step')
  if (offPre !== undefined) disposers.push(toDisposer(offPre))

  const offCompact = registerEffect(ctx, () => {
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
  }, 'pstack: session/event')
  if (offCompact !== undefined) disposers.push(toDisposer(offCompact))

  return () => { for (const d of disposers) d() }
}

/** 注册 systemPrompt.context 贡献（同步文本函数读取内存态）；返回清理器。 */
export function registerPromptContext(ctx: unknown, deps: { workflow: WorkflowService; logger: LoggerPort }): () => void {
  const sp = getService<HostSystemPromptService>(ctx, 'systemPrompt')
  if (!sp || typeof sp.context !== 'function') return () => {}
  const off = registerEffect(ctx, () => {
    const r = sp.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      interpolate: false,
      required: true,
      text: (context: unknown): string => {
        try {
          const session = isRec(context) ? context.session as Record<string, unknown> | undefined : undefined
          const sid = extractSessionId(session)
          if (!sid) return ''
          return deps.workflow.renderContext(sid)
        } catch {
          return ''
        }
      },
    })
    return r
  }, 'pstack: systemPrompt.context')
  return toDisposer(off)
}

/**
 * 从宿主 Session 只读推导上下文占用：最近一次成功压缩之后的最后 assistant/message usage
 * （TokenUsage 各计数互斥：未缓存输入 + 缓存读 + 缓存写 + 输出）与 requestContext().contextWindow。
 * 找不到/形状不符时返回空对象，由 domain 仅按轮次阈值判断。
 */
export function readContextUsage(agent: unknown): { usedTokens?: number; contextWindow?: number } {
  try {
    const session = isRec(agent) ? agent.session as Record<string, unknown> | undefined : undefined
    if (!session) return {}
    const rc = typeof session.requestContext === 'function' ? session.requestContext() : undefined
    const contextWindow = isRec(rc) && typeof rc.contextWindow === 'number' && Number.isFinite(rc.contextWindow) && rc.contextWindow > 0
      ? Math.floor(rc.contextWindow) : undefined
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : typeof session.ownEvents === 'function' ? session.ownEvents() : undefined
    let usedTokens: number | undefined
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i] as Record<string, unknown> | undefined
        if (!isRec(ev)) continue
        if (ev.type === 'compaction/end') {
          if (!(isRec(ev.data) && ev.data.error)) break // 成功压缩后旧 usage 失效，等待下一次响应
          continue
        }
        if (ev.type !== 'assistant/message') continue
        const u = isRec(ev.data) ? ev.data.usage as Record<string, unknown> | undefined : undefined
        if (!isRec(u)) continue
        let total: number | undefined
        if (typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) && u.totalTokens > 0) total = u.totalTokens
        else {
          const parts = [u.inputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.outputTokens]
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
          if (typeof u.inputTokens === 'number' && typeof u.outputTokens === 'number') {
            const sum = parts.reduce((a, b) => a + b, 0)
            if (sum > 0) total = sum
          }
        }
        if (total !== undefined) { usedTokens = Math.floor(total); break }
      }
    }
    return {
      ...(usedTokens !== undefined ? { usedTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    }
  } catch {
    return {}
  }
}

function extractSessionId(obj: unknown): string | undefined {
  if (!isRec(obj)) return undefined
  const session = obj.session as Record<string, unknown> | undefined
  const candidates: unknown[] = [obj.id, session?.id, obj.sessionId]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c
  return undefined
}