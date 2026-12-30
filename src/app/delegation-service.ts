/**
 * DelegationService：pstack_subagent 的解析→准入→派发→台账→超时/取消→中断 全生命周期。
 * 所有宿主调用经 SubagentPort；角色路由/预算只由 RoleService 计算。
 */
import { randomBytes } from 'node:crypto'
import { clamp } from '../shared/util.js'
import { correlationId, fail, ok, type PstackCode, type Result } from '../shared/errors.js'
import { ERROR_CATALOG } from '../shared/errors.js'
import { DELEGATE_PRESET_NAMES, MAX_PROMPT_LEN } from '../shared/constants.js'
import {
  activeCount,
  createRecord,
  deriveChildName,
  isTerminal,
  pruneRecords,
  summarizeOutput,
  transition,
  type DelegateRecord,
} from '../domain/delegation/ledger.js'
import { findRole } from '../domain/roles/resolve.js'
import { isCancelledResult, mapSpawnError, type DelegateOutcome, type DelegateRequest } from './delegation-types.js'
import { buildDelegateOutcome, routeOutcomeFields } from './delegation-outcome.js'
import { buildSpawnRequest, clampTimeoutMs } from './delegation-spawn.js'
import type { RoleService } from './role-service.js'
import type { WorkflowService } from './workflow-service.js'
import type { ClockPort, LoggerPort, Settings, SpawnResult, SubagentPort } from './ports.js'
import type { ObservabilityService } from './observability.js'

export type { DelegateOutcome, DelegateRequest } from './delegation-types.js'

const RECORD_TTL_MS = 60 * 60 * 1000
const MAX_BG_RECORDS = 32

interface RunningMeta {
  controller: AbortController
  cancelTimer?: () => void
  timedOut: boolean
  parentAgent: unknown
  parentSessionId: string
  cleanupSignal?: () => void
}

export class DelegationService {
  private records: DelegateRecord[] = []
  private readonly running = new Map<string, RunningMeta>()
  private cancelPrune: (() => void) | null = null

  constructor(
    private readonly deps: {
      subagents: SubagentPort
      roles: RoleService
      workflow: WorkflowService
      observability: ObservabilityService
      clock: ClockPort
      logger: LoggerPort
      settings: () => Settings
    },
  ) {
    this.cancelPrune = this.deps.clock.setInterval(() => this.prune(), 5 * 60 * 1000)
  }

  private prune(): void {
    try {
      this.records = pruneRecords(this.records, this.deps.clock.now(), RECORD_TTL_MS)
    } catch {
      /* ignore */
    }
  }

  getRecordsForTest(): readonly DelegateRecord[] {
    return this.records
  }

  async delegate(req: DelegateRequest): Promise<Result<DelegateOutcome>> {
    const { subagents, roles, settings } = this.deps
    const cfg = settings()
    if (!cfg.delegate.enabled) return fail('PSTACK_HOST_CAPABILITY_MISSING', undefined, '委派能力已在配置中关闭（delegate.enabled=false）')
    if (!subagents.available()) return fail('PSTACK_HOST_CAPABILITY_MISSING', undefined, '宿主 subagent 服务不可用')
    if (typeof req.parentSessionId !== 'string' || !req.parentSessionId) return fail('PSTACK_ARG_INVALID', undefined, '缺少父会话')
    if (typeof req.prompt !== 'string' || req.prompt.trim() === '') return fail('PSTACK_ARG_INVALID', undefined, 'prompt 不能为空')
    if (req.prompt.length > MAX_PROMPT_LEN)
      return fail('PSTACK_ARG_INVALID', undefined, `prompt 过长（${req.prompt.length} > ${MAX_PROMPT_LEN}）`)
    if (req.signal?.aborted) return fail('PSTACK_DELEGATE_CANCELLED', undefined, '调用已取消')
    const def = findRole(req.role)
    if (!def) return fail('PSTACK_ROLE_UNKNOWN', undefined, `"${req.role}"`)
    const preset = req.preset ?? cfg.delegate.defaultAgentPreset
    if (!(DELEGATE_PRESET_NAMES as readonly string[]).includes(preset)) {
      return fail('PSTACK_DELEGATE_PRESET_UNAVAILABLE', { allowed: DELEGATE_PRESET_NAMES }, `未知预置 "${preset}"`)
    }
    const resolved = await roles.resolve(def.key, {
      ...(req.argsRoute ? { argsRoute: req.argsRoute } : {}),
      ...(req.panelIndex !== undefined ? { panelIndex: req.panelIndex } : {}),
      ...(req.parentRoute ? { parent: req.parentRoute } : {}),
      ...(req.budgetOverride ? { budgetOverride: req.budgetOverride } : {}),
    })
    if (!resolved.ok) return resolved
    // 取消可能发生在角色解析的异步等待期间（监听器在解析后才挂载），此处补一次闸门。
    if (req.signal?.aborted) return fail('PSTACK_DELEGATE_CANCELLED', undefined, '调用已取消')
    const pick = resolved.value
    const routeFields = routeOutcomeFields(pick)

    // 准入：宿主容量与本地台账双重校验，取更严格者
    const ledgerActive = activeCount(this.records.filter((r) => r.parentSessionId === req.parentSessionId))
    let hostCap: { limit: number; active?: number } | undefined
    try {
      hostCap = subagents.capacityOf(req.parentAgent)
    } catch {
      hostCap = undefined
    }
    const configuredLimit = Math.max(1, Math.min(16, cfg.delegate.maxActivePerParent))
    const limit = hostCap ? Math.max(0, Math.min(configuredLimit, Math.floor(hostCap.limit))) : configuredLimit
    const active = Math.max(ledgerActive, hostCap?.active ?? 0)
    if (limit <= 0 || active >= limit) {
      return fail('PSTACK_DELEGATE_CAPACITY', { limit, active, retryAfterMs: 1500 }, `并发 ${active}/${limit}`)
    }
    // 后台占用保护：避免父会话在会话结束后跨会话泄漏活跃任务
    const bgCount = this.records.filter((r) => r.parentSessionId === req.parentSessionId && !isTerminal(r.state)).length
    if (req.background && bgCount >= MAX_BG_RECORDS)
      return fail('PSTACK_DELEGATE_CAPACITY', { limit: MAX_BG_RECORDS, active: bgCount, retryAfterMs: 3000 })

    const now = this.deps.clock.now()
    const rid = `d_${randomBytes(5).toString('hex')}`
    const corr = correlationId()
    const activeNames = this.records.filter((r) => r.parentSessionId === req.parentSessionId && !isTerminal(r.state)).map((r) => r.name)
    const name = deriveChildName(def.key, req.prompt, activeNames, rid)
    const rec = createRecord({
      rid,
      parentSessionId: req.parentSessionId,
      name,
      role: def.key,
      ...(req.panelIndex !== undefined ? { panelIndex: req.panelIndex } : {}),
      preset,
      route: pick.picked,
      now,
      correlationId: corr,
    })
    this.records.push(rec)
    this.prune()

    const timeoutMs = clampTimeoutMs(req.timeoutMs)
    const controller = new AbortController()
    const meta: RunningMeta = { controller, timedOut: false, parentAgent: req.parentAgent, parentSessionId: req.parentSessionId }
    this.running.set(rid, meta)
    const abortHook = (): void => {
      controller.abort()
      this.cancelChild(rid, req.parentAgent)
    }
    if (req.signal) {
      req.signal.addEventListener('abort', abortHook, { once: true })
      meta.cleanupSignal = () => req.signal?.removeEventListener('abort', abortHook)
    }

    let handle: Awaited<ReturnType<SubagentPort['start']>>
    try {
      handle = await subagents.start(
        buildSpawnRequest({
          parentAgent: req.parentAgent,
          parentSessionId: req.parentSessionId,
          roleKey: def.key,
          prompt: req.prompt,
          ...(pick.def.panel ? { panelIndex: pick.pickedIndex } : {}),
          preset,
          picked: pick.picked,
          name,
          maxDepth: clamp(Math.floor(cfg.delegate.maxDepth), 0, 4),
          signal: controller.signal,
        }),
      )
    } catch (e) {
      this.running.delete(rid)
      meta.cleanupSignal?.()
      this.finish(rid, 'failed', { errorCode: 'PSTACK_DELEGATE_SPAWN_FAILED', correlationId: corr })
      this.deps.observability.recordError(
        'PSTACK_DELEGATE_SPAWN_FAILED',
        corr,
        e instanceof Error ? e.message : String(e),
        req.parentSessionId,
      )
      this.deps.logger.warn('delegate.spawn_failed', { rid, correlationId: corr, error: e instanceof Error ? e.message : String(e) })
      return mapSpawnError(e)
    }
    this.records = this.records.map((r) =>
      r.rid === rid
        ? {
            ...r,
            state: transition(r.state, 'running'),
            ...(handle.childId ? { childId: handle.childId } : {}),
            ...(handle.runId ? { runId: handle.runId } : {}),
          }
        : r,
    )
    // 关闭取消竞态：AbortSignal 在宿主 start 期间触发时（此时尚无 childId），拿到 childId 后补发中断
    if (controller.signal.aborted && handle.childId) {
      this.cancelChild(rid, req.parentAgent)
    }
    this.deps.observability.increment('delegate.started')
    this.deps.logger.info('delegate.started', {
      rid,
      role: def.key,
      route: pick.effectiveSummary,
      preset,
      ...(handle.presetMode ? { presetMode: handle.presetMode } : {}),
      ...(handle.presetReason ? { presetReason: handle.presetReason } : {}),
      background: !!req.background,
      correlationId: corr,
    })

    const startedAt = now
    let cancelTimeout: (() => void) | undefined
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      // 即使宿主未返回 childId（较新/异构宿主形状）也强制超时收敛，避免调用方永久悬挂；能否 interrupt 由 childId 决定。
      cancelTimeout = this.deps.clock.setTimeout(() => {
        meta.timedOut = true
        controller.abort()
        if (handle.childId) this.cancelChild(rid, req.parentAgent)
        resolve('timeout')
      }, timeoutMs)
      meta.cancelTimer = cancelTimeout
    })

    const finalize = async (): Promise<Result<DelegateOutcome>> => {
      const resultPromise: Promise<{ kind: 'result'; r: SpawnResult }> = handle.result.then(
        (r): { kind: 'result'; r: SpawnResult } => ({ kind: 'result', r }),
        (e: unknown): { kind: 'result'; r: SpawnResult } => ({
          kind: 'result',
          r: { ok: false, code: 'PSTACK_DELEGATE_FAILED', message: e instanceof Error ? e.message : String(e) },
        }),
      )
      const outcome = await Promise.race([resultPromise, timeoutPromise.then(() => ({ kind: 'timeout' as const }))])
      cancelTimeout?.()
      this.running.delete(rid)
      meta.cleanupSignal?.()
      const durationMs = this.deps.clock.now() - startedAt
      if (outcome.kind === 'timeout' || meta.timedOut) {
        this.finish(rid, 'failed', { errorCode: 'PSTACK_DELEGATE_TIMEOUT', correlationId: corr, stopReason: 'timeout' })
        this.deps.observability.increment('delegate.timeouts')
        this.deps.observability.recordError('PSTACK_DELEGATE_TIMEOUT', corr, `子代理超过 ${timeoutMs}ms 未完成`, req.parentSessionId)
        this.deps.workflow.recordError(req.parentSessionId, 'PSTACK_DELEGATE_TIMEOUT', corr)
        return fail('PSTACK_DELEGATE_TIMEOUT', { rid, childId: handle.childId, runId: handle.runId, durationMs, timeoutMs })
      }
      const r = outcome.r
      if (r.ok) {
        const summary = r.summary ?? summarizeOutput(r.output)
        this.finish(rid, 'done', { ...(summary ? { summary } : {}), ...(r.stopReason ? { stopReason: r.stopReason } : {}) })
        this.deps.observability.increment('delegate.completed')
        return ok(
          buildDelegateOutcome({
            rid,
            name,
            role: def.key,
            ...(pick.def.panel ? { panelIndex: pick.pickedIndex } : {}),
            preset,
            handle,
            routeFields,
            status: 'completed',
            durationMs,
            timeoutMs,
            extras: {
              ...(r.stopReason ? { stopReason: r.stopReason } : {}),
              ...(summary ? { summary } : {}),
              ...(r.output !== undefined ? { output: r.output } : {}),
            },
          }),
        )
      }
      const cancelled = r.cancelled || isCancelledResult(r.stopReason)
      if (cancelled && !meta.timedOut) {
        this.finish(rid, 'cancelled', {
          errorCode: 'PSTACK_DELEGATE_CANCELLED',
          correlationId: corr,
          ...(r.stopReason ? { stopReason: r.stopReason } : {}),
        })
        this.deps.observability.increment('delegate.cancelled')
        return fail('PSTACK_DELEGATE_CANCELLED', { rid, childId: handle.childId, runId: handle.runId, durationMs })
      }
      const code: PstackCode = r.code && r.code in ERROR_CATALOG ? (r.code as PstackCode) : 'PSTACK_DELEGATE_SPAWN_FAILED'
      this.finish(rid, 'failed', {
        errorCode: code,
        correlationId: corr,
        ...(r.stopReason ? { stopReason: r.stopReason } : {}),
        ...(r.message ? { summary: r.message.slice(0, 500) } : {}),
      })
      this.deps.observability.increment('delegate.failed')
      this.deps.observability.recordError(code, corr, r.message || 'subagent failed', req.parentSessionId)
      this.deps.workflow.recordError(req.parentSessionId, code, corr)
      this.deps.logger.warn('delegate.failed', { rid, code, stopReason: r.stopReason, correlationId: corr })
      return fail(code, { rid, childId: handle.childId, runId: handle.runId, durationMs, stopReason: r.stopReason }, r.message)
    }

    if (req.background) {
      void finalize()
        .then((r) => {
          if (!r.ok) this.deps.logger.info('delegate.background_finished', { rid, ok: false, code: r.code })
          else this.deps.logger.info('delegate.background_finished', { rid, ok: true })
        })
        .catch(() => {})
      return ok(
        buildDelegateOutcome({
          rid,
          name,
          role: def.key,
          ...(pick.def.panel ? { panelIndex: pick.pickedIndex } : {}),
          preset,
          handle,
          routeFields,
          status: 'running',
          durationMs: 0,
          timeoutMs,
        }),
      )
    }
    return finalize()
  }

  /** 幂等进入 cancelling 并单次调用宿主 interrupt（容忍同步抛错/非 Promise 返回）。 */
  private cancelChild(rid: string, parentAgent: unknown): void {
    const r = this.records.find((x) => x.rid === rid)
    if (!r || !r.childId || r.state === 'cancelling' || isTerminal(r.state)) return
    this.records = this.records.map((x) => (x.rid === rid ? { ...x, state: transition(x.state, 'cancelling') } : x))
    try {
      void Promise.resolve(this.deps.subagents.interrupt(r.childId, parentAgent)).catch(() => undefined)
    } catch {
      /* ignore */
    }
  }

  private finish(
    rid: string,
    state: 'done' | 'failed' | 'cancelled',
    patch: { summary?: string; stopReason?: string; errorCode?: string; correlationId?: string },
  ): void {
    const now = this.deps.clock.now()
    this.records = this.records.map((r) => {
      if (r.rid !== rid) return r
      let st = r.state
      for (const target of state === 'done' ? ['done' as const] : state === 'cancelled' ? ['cancelled' as const] : ['failed' as const]) {
        if (st !== target) st = transition(st, target)
      }
      return { ...r, state: st, endedAt: now, ...patch }
    })
  }

  async interrupt(
    parentSessionId: string,
    parentAgent: unknown,
    target: string,
  ): Promise<Result<{ rid: string; name: string; childId: string; state: string }>> {
    if (!this.deps.subagents.available()) return fail('PSTACK_HOST_CAPABILITY_MISSING', undefined, '宿主 subagent 服务不可用')
    const t = String(target ?? '').trim()
    if (!t) return fail('PSTACK_ARG_INVALID', undefined, 'target 不能为空')
    const rec = this.records.find(
      (r) =>
        r.parentSessionId === parentSessionId && !isTerminal(r.state) && (r.childId === t || r.name === t || r.rid === t || r.runId === t),
    )
    if (!rec) return fail('PSTACK_DELEGATE_NOT_FOUND', undefined, `"${t}"`)
    if (!rec.childId) return fail('PSTACK_DELEGATE_INTERRUPT_DENIED', undefined, '子代理尚未获得 childId')
    let okInterrupt = false
    try {
      okInterrupt = await this.deps.subagents.interrupt(rec.childId, parentAgent)
    } catch {
      okInterrupt = false
    }
    if (!okInterrupt) return fail('PSTACK_DELEGATE_INTERRUPT_DENIED', undefined, `无法中断 "${rec.name}"`)
    this.records = this.records.map((r) => (r.rid === rec.rid ? { ...r, state: transition(r.state, 'cancelling') } : r))
    this.running.get(rec.rid)?.controller.abort()
    this.deps.observability.increment('delegate.interrupt_requested')
    return ok({ rid: rec.rid, name: rec.name, childId: rec.childId, state: 'cancelling' })
  }

  list(parentSessionId: string): { active: DelegateRecord[]; recent: DelegateRecord[] } {
    const mine = this.records.filter((r) => r.parentSessionId === parentSessionId)
    return {
      active: mine.filter((r) => !isTerminal(r.state)).map((r) => ({ ...r })),
      recent: mine
        .filter((r) => isTerminal(r.state))
        .slice(-10)
        .map((r) => ({ ...r })),
    }
  }

  /** 宿主内建 subagent/end 事件的轻量同步（仅更新 stopReason，不改变终态判定权）。 */
  noteHostEnd(runId: string | undefined, stopReason: string | undefined): void {
    if (!runId || !stopReason) return
    this.records = this.records.map((r) => (r.runId === runId && !isTerminal(r.state) ? { ...r, stopReason } : r))
  }

  async dispose(): Promise<void> {
    if (this.cancelPrune) {
      this.cancelPrune()
      this.cancelPrune = null
    }
    for (const [, meta] of this.running) {
      meta.cleanupSignal?.()
      meta.cancelTimer?.()
      // 不主动中断宿主子代理（宿主会管理）；仅做本地清理，避免插件卸载卡住
    }
    this.running.clear()
  }
}
