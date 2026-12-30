/**
 * ScriptService：白名单脚本运行器（15 全文）。
 * - 参数白名单 + argv 直传（shell:false）、最小环境变量
 * - 并发 2、超时（默认 120s / 上限 600s）、输出 256KiB/流、杀进程树、取消
 * - 工作区边界校验（realpath 防符号链接逃逸）、scratch 隔离产物、统一日志/指标
 * 进程执行细节委托 ScriptJobRunner（ProcessPort 注入）。
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
  SCRIPT_DEFAULT_TIMEOUT_MS,
  SCRIPT_JOBS_TERMINAL_KEEP,
  SCRIPT_MAX_CONCURRENCY,
  SCRIPT_MAX_TIMEOUT_MS,
  SCRIPT_OUTPUT_LIMIT_BYTES,
  SCRATCH_TTL_DAYS,
  type ScriptId,
} from '../shared/constants.js'
import { correlationId, fail, ok, type PstackCode, type Result } from '../shared/errors.js'
import { clamp, dayKey, safeFileStem } from '../shared/util.js'
import {
  SCRIPT_DESCRIPTORS,
  buildChildEnv,
  buildScriptInvocation,
  descriptorSummary,
  isScriptId,
  type ScriptDescriptor,
} from '../domain/script/registry.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FilePort, LoggerPort, ProcessPort, Settings } from './ports.js'
import type { ObservabilityService } from './observability.js'
import { ScriptJobRunner } from './script-execution.js'
import { preflightScript, verifyScriptCwd, verifyScriptInputPaths } from './script-guards.js'
import type { RunScriptInput, ScriptJob } from './script-types.js'

export type { RunScriptInput, ScriptJob, ScriptArtifact, ScriptStatus } from './script-types.js'

interface JobEntry {
  runner: ScriptJobRunner
  final?: ScriptJob
  scratchSubdir?: string
}

export class ScriptService {
  private readonly jobs = new Map<string, JobEntry>()
  private active = 0
  private readonly nodeBin: string
  private readonly pluginRoot: string
  private initialized = false

  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      observability: ObservabilityService
      logger: LoggerPort
      settings: () => Settings
      proc: ProcessPort
      baseEnv: () => Record<string, string | undefined>
      pluginRoot: string
      nodeBin?: string
      shPath?: () => string | undefined
      hasBinary?: (name: string) => boolean
    },
  ) {
    this.nodeBin = deps.nodeBin ?? 'node'
    this.pluginRoot = deps.pluginRoot
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    await this.pruneScratch().catch(() => {})
  }

  /** 清理超过 ttl 天的 scratch 日目录（YYYYMMDD）。 */
  async pruneScratch(now = this.deps.clock.now()): Promise<number> {
    let removed = 0
    try {
      const entries = await this.deps.files.listDir(this.deps.paths.scratchDir)
      const cutoff = now - SCRATCH_TTL_DAYS * 24 * 60 * 60 * 1000
      for (const e of entries) {
        if (!e.isDirectory || !/^\d{8}$/.test(e.name)) continue
        const y = Number(e.name.slice(0, 4))
        const m = Number(e.name.slice(4, 6))
        const d = Number(e.name.slice(6, 8))
        const t = Date.UTC(y, m - 1, d)
        const parsed = new Date(t)
        // 拒绝 Date.UTC 自动进位的非法日期（如 20261399），避免误删新鲜目录
        if (parsed.getUTCFullYear() !== y || parsed.getUTCMonth() !== m - 1 || parsed.getUTCDate() !== d) continue
        if (t < cutoff) {
          try {
            await this.deps.files.remove(join(this.deps.paths.scratchDir, e.name))
            removed++
          } catch {
            /* 单个目录删除失败不影响其余清理 */
          }
        }
      }
    } catch {
      /* 目录不存在或不可读时忽略 */
    }
    return removed
  }

  listDescriptors(): ScriptDescriptor[] {
    return Object.values(SCRIPT_DESCRIPTORS)
  }
  describe(): ReturnType<typeof descriptorSummary>[] {
    return Object.values(SCRIPT_DESCRIPTORS).map(descriptorSummary)
  }

  listJobs(limit = 20): ScriptJob[] {
    return [...this.jobs.values()]
      .map((j) => this.snapshotEntry(j))
      .slice(-Math.max(1, Math.min(50, limit)))
      .reverse()
  }

  getJob(jobId: string): ScriptJob | undefined {
    const j = this.jobs.get(jobId)
    return j ? this.snapshotEntry(j) : undefined
  }

  private snapshotEntry(entry: JobEntry): ScriptJob {
    return entry.final ? { ...entry.final } : entry.runner.snapshot()
  }

  private sessionScratch(sessionId: string | undefined, now: number): string {
    return join(this.deps.paths.scratchDir, dayKey(now), safeFileStem(sessionId && sessionId.length ? sessionId : 'global'))
  }

  private pruneJobs(): void {
    const terminal = [...this.jobs.values()].filter((j) => j.final).sort((a, b) => (a.final?.startedAt ?? 0) - (b.final?.startedAt ?? 0))
    const overflow = this.jobs.size - (SCRIPT_JOBS_TERMINAL_KEEP + SCRIPT_MAX_CONCURRENCY)
    if (overflow <= 0) return
    for (const old of terminal.slice(0, overflow)) this.jobs.delete(old.final!.jobId)
  }

  async run(input: RunScriptInput): Promise<Result<{ job: ScriptJob; pending?: boolean }>> {
    const cfg = this.deps.settings()
    if (!cfg.scripts.enabled) return fail('PSTACK_SCRIPT_DISABLED')
    const script = String(input.script ?? '')
    if (!isScriptId(script)) return fail('PSTACK_SCRIPT_UNKNOWN', { allowed: Object.keys(SCRIPT_DESCRIPTORS) }, `"${script}"`)
    const allow = cfg.scripts.allow
    if (Array.isArray(allow) && allow.length && !allow.includes(script))
      return fail('PSTACK_SCRIPT_DISABLED', { allow }, `"${script}" 未在 scripts.allow 中`)
    const rawArgs = input.args
    if (
      script === 'watch-pr' &&
      rawArgs &&
      typeof rawArgs === 'object' &&
      !Array.isArray(rawArgs) &&
      (rawArgs as Record<string, unknown>).status_only === false &&
      input.background !== true
    ) {
      return fail(
        'PSTACK_SCRIPT_ARG_INVALID',
        { param: 'background' },
        'watch-pr 轮询模式（status_only=false）必须设置 background=true；单次查询请使用 status_only=true',
      )
    }
    if (this.active >= SCRIPT_MAX_CONCURRENCY) {
      return fail(
        'PSTACK_SCRIPT_BUSY',
        { active: this.active, limit: SCRIPT_MAX_CONCURRENCY, retryAfterMs: 1000 },
        `并发 ${this.active}/${SCRIPT_MAX_CONCURRENCY}`,
      )
    }
    // 同步占位，防止并发检查竞态；任何提前返回都必须释放
    this.active++
    let releaseActive = true
    const release = (): void => {
      if (releaseActive) {
        releaseActive = false
        this.active = Math.max(0, this.active - 1)
      }
    }
    try {
      return await this.runReserved(script, input, cfg, release)
    } catch (e) {
      release()
      throw e
    }
  }

  private async runReserved(
    script: ScriptId,
    input: RunScriptInput,
    cfg: Settings,
    release: () => void,
  ): Promise<Result<{ job: ScriptJob; pending?: boolean }>> {
    const cwdRes = await verifyScriptCwd(this.deps.files, cfg, input.cwd)
    if (!cwdRes.ok) {
      release()
      return cwdRes
    }
    const realCwd = cwdRes.value
    const rawArgs = input.args === undefined || input.args === null ? {} : input.args
    if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      release()
      return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, 'args 必须是对象')
    }
    const pathCheck = await verifyScriptInputPaths(this.deps.files, script, rawArgs as Record<string, unknown>, realCwd)
    if (!pathCheck.ok) {
      release()
      return pathCheck
    }
    const pre = await preflightScript({
      files: this.deps.files,
      scriptId: script,
      pluginRoot: this.pluginRoot,
      ...(this.deps.hasBinary ? { hasBinary: this.deps.hasBinary } : {}),
      ...(this.deps.shPath ? { shPath: this.deps.shPath } : {}),
    })
    if (!pre.ok) {
      release()
      return pre
    }

    const corr = correlationId()
    const jobId = `s_${randomBytes(4).toString('hex')}`
    const now = this.deps.clock.now()
    const sessionScratch = this.sessionScratch(input.sessionId, now)
    try {
      await this.deps.files.mkdirp(sessionScratch)
    } catch {
      /* decision-log 会给出清晰失败 */
    }
    const timeoutMs = clamp(Math.floor(input.timeoutMs ?? cfg.scripts.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS), 1000, SCRIPT_MAX_TIMEOUT_MS)
    const background = !!input.background
    const build = buildScriptInvocation(script, rawArgs, {
      nodeBin: this.nodeBin,
      pluginRoot: this.pluginRoot,
      cwd: realCwd,
      scratchDir: sessionScratch,
      ...(this.deps.shPath?.() ? { shBin: this.deps.shPath!() } : {}),
      jobId,
    })
    if (!build.ok) {
      release()
      return build
    }
    const built = build.value

    const baseJob: ScriptJob = {
      jobId,
      scriptId: script,
      status: 'running',
      startedAt: now,
      exitCode: null,
      stdoutSummary: '',
      stderrSummary: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      truncated: false,
      timedOut: false,
      cancelled: false,
      correlationId: corr,
      timeoutMs,
      background,
    }
    const scratchSubdir =
      script === 'statechart-tla' || script === 'statechart-lean' ? join(sessionScratch, `statechart-${jobId}`) : undefined
    const runner = new ScriptJobRunner(
      {
        proc: this.deps.proc,
        files: this.deps.files,
        clock: this.deps.clock,
        logger: this.deps.logger,
        onSettled: (finalJob) => {
          const entry = this.jobs.get(jobId)
          if (entry) entry.final = finalJob
          release()
          this.pruneJobs()
          this.recordOutcome(finalJob)
        },
      },
      {
        baseJob,
        build: built,
        cwd: realCwd,
        env: buildChildEnv(this.deps.baseEnv(), built.envExtra),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(scratchSubdir ? { scratchSubdir } : {}),
      },
    )
    const entry: JobEntry = { runner, ...(scratchSubdir ? { scratchSubdir } : {}) }
    this.jobs.set(jobId, entry)
    this.deps.observability.increment('script.runs')
    this.deps.observability.increment(`script.${script}.runs`)
    runner.start()

    if (background) return ok({ job: runner.snapshot(), pending: true })
    // 前台：工具层有自身超时预算；至多等待 timeoutMs + 4s，之后返回 pending 让调用方轮询/取消
    const raced = await new Promise<ScriptJob>((resolve) => {
      let settled = false
      const cancel = this.deps.clock.setTimeout(() => {
        if (settled) return
        settled = true
        resolve(runner.snapshot())
      }, timeoutMs + 4000)
      void runner.done.then((j) => {
        cancel()
        if (settled) return
        settled = true
        resolve(j)
      })
    })
    if (raced.status === 'running') return ok({ job: raced, pending: true })
    if (raced.status === 'succeeded') return ok({ job: raced })
    const code: PstackCode = raced.errorCode ?? 'PSTACK_SCRIPT_FAILED'
    return fail(code, { job: raced }, summarizeJobFailure(raced))
  }

  private recordOutcome(job: ScriptJob): void {
    const okRun = job.status === 'succeeded'
    this.deps.observability.increment(okRun ? 'script.succeeded' : `script.${job.status}`)
    if (job.status !== 'succeeded') {
      this.deps.observability.recordError(
        job.errorCode ?? 'PSTACK_SCRIPT_FAILED',
        job.correlationId,
        `${job.scriptId}: ${job.status}`,
        job.jobId,
      )
      this.deps.logger.warn('script.failed', {
        jobId: job.jobId,
        script: job.scriptId,
        status: job.status,
        exitCode: job.exitCode,
        correlationId: job.correlationId,
      })
    } else {
      this.deps.logger.info('script.succeeded', {
        jobId: job.jobId,
        script: job.scriptId,
        durationMs: job.durationMs,
        correlationId: job.correlationId,
      })
    }
  }

  async cancel(jobId: string): Promise<Result<ScriptJob>> {
    const entry = this.jobs.get(jobId)
    if (!entry) return fail('PSTACK_ARG_INVALID', undefined, `未知任务 "${jobId}"`)
    if (entry.final) return fail('PSTACK_SCRIPT_FAILED', { job: { ...entry.final } }, '任务已结束，无法取消')
    entry.runner.cancel()
    return ok({ ...entry.runner.snapshot(), cancelled: true })
  }

  async dispose(): Promise<void> {
    const pending: Promise<ScriptJob>[] = []
    for (const entry of this.jobs.values()) {
      if (!entry.final) {
        try {
          entry.runner.cancel()
        } catch {
          /* ignore */
        }
        pending.push(entry.runner.done.catch(() => entry.runner.snapshot()))
      }
    }
    if (!pending.length) return
    await new Promise<void>((resolve) => {
      let settled = false
      const cancel = this.deps.clock.setTimeout(() => {
        if (!settled) {
          settled = true
          resolve()
        }
      }, 1500)
      void Promise.allSettled(pending).then(() => {
        cancel()
        if (!settled) {
          settled = true
          resolve()
        }
      })
    })
  }
}

function summarizeJobFailure(job: ScriptJob): string {
  const tail = job.stderrSummary || job.stdoutSummary
  const first = tail.replace(/\s+/g, ' ').trim().slice(0, 240)
  switch (job.status) {
    case 'timed_out':
      return `超过 ${job.timeoutMs}ms 已终止`
    case 'limit_exceeded':
      return `输出超过 ${Math.floor(SCRIPT_OUTPUT_LIMIT_BYTES / 1024)}KiB 已终止`
    case 'cancelled':
      return '已取消'
    default:
      return `退出码 ${job.exitCode ?? 'null'}${first ? `：${first}` : ''}`
  }
}
