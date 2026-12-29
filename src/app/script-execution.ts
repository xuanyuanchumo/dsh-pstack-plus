/**
 * 单个脚本任务的进程执行器（app 层）：经 ProcessPort 启动、流式截断、超时/取消/杀进程树、产物收集。
 * 不直接依赖 node:child_process 或真实定时器（ADR-007 分层与时钟端口）。
 */
import { SCRIPT_KILL_GRACE_MS, SCRIPT_OUTPUT_LIMIT_BYTES, SCRIPT_SUMMARY_BYTES } from '../shared/constants.js'
import type { PstackCode } from '../shared/errors.js'
import { redactText, truncateBytes } from '../shared/util.js'
import type { BuiltInvocation } from '../domain/script/registry.js'
import type { ScriptJob, ScriptStatus } from './script-types.js'
import type { ClockPort, FilePort, LoggerPort, ProcessHandle, ProcessPort } from './ports.js'

export interface JobRunnerDeps {
  proc: ProcessPort
  files: FilePort
  clock: ClockPort
  logger: LoggerPort
  onSettled: (job: ScriptJob) => void
}

export interface JobStartParams {
  baseJob: ScriptJob
  build: BuiltInvocation
  cwd: string
  env: Record<string, string | undefined>
  signal?: AbortSignal
  scratchSubdir?: string
}

/** 执行一个脚本任务；返回句柄用于查询快照、取消与等待终态。 */
export class ScriptJobRunner {
  private job: ScriptJob
  private handle: ProcessHandle | null = null
  private settled = false
  private finishing = false
  private limitExceeded = false
  private cancelTimeout?: () => void
  private cancelFallback?: () => void
  private cleanupAbort?: () => void
  private readonly stdoutChunks: Uint8Array[] = []
  private readonly stderrChunks: Uint8Array[] = []
  private stdoutBytes = 0
  private stderrBytes = 0
  readonly done: Promise<ScriptJob>
  private resolveDone!: (job: ScriptJob) => void

  constructor(
    private readonly deps: JobRunnerDeps,
    private readonly params: JobStartParams,
  ) {
    this.job = { ...params.baseJob }
    this.done = new Promise<ScriptJob>((resolve) => {
      this.resolveDone = resolve
    })
  }

  snapshot(): ScriptJob {
    return { ...this.job }
  }
  isSettled(): boolean {
    return this.settled
  }

  start(): void {
    const { proc, clock } = this.deps
    let child: ProcessHandle
    try {
      child = proc.spawn(this.params.build.cmd, this.params.build.argv, { cwd: this.params.cwd, env: this.params.env })
    } catch (e) {
      void this.finish({ status: 'failed', exitCode: null, stderrSummary: shortError(e) }, 'PSTACK_SCRIPT_FAILED')
      return
    }
    this.handle = child
    child.stdout?.on('data', (chunk) => this.onData('stdout', chunk))
    child.stderr?.on('data', (chunk) => this.onData('stderr', chunk))
    child.on('error', (err: Error & { code?: string }) => {
      const code: PstackCode = err.code === 'ENOENT' ? 'PSTACK_SCRIPT_RUNTIME_MISSING' : 'PSTACK_SCRIPT_FAILED'
      void this.finish({ status: 'failed', exitCode: null, stderrSummary: shortError(err) }, code)
    })
    child.on('close', (code: number | null, signal: string | null) => {
      const outText = truncateBytes(redactText(concatText(this.stdoutChunks)), SCRIPT_SUMMARY_BYTES).text
      const errText = truncateBytes(redactText(concatText(this.stderrChunks)), SCRIPT_SUMMARY_BYTES).text
      const truncated = this.stdoutBytes > SCRIPT_OUTPUT_LIMIT_BYTES || this.stderrBytes > SCRIPT_OUTPUT_LIMIT_BYTES
      let status: ScriptStatus = 'failed'
      let errCode: PstackCode | undefined
      if (this.limitExceeded) {
        status = 'limit_exceeded'
        errCode = 'PSTACK_SCRIPT_OUTPUT_LIMIT'
      } else if (this.job.timedOut) {
        status = 'timed_out'
        errCode = 'PSTACK_SCRIPT_TIMEOUT'
      } else if (this.job.cancelled) {
        status = 'cancelled'
        errCode = 'PSTACK_SCRIPT_CANCELLED'
      } else if (code === 0) status = 'succeeded'
      else {
        status = 'failed'
        errCode = 'PSTACK_SCRIPT_FAILED'
      }
      void this.finish(
        {
          status,
          exitCode: code,
          signal: signal ?? null,
          stdoutSummary: outText,
          stderrSummary: errText,
          stdoutBytes: this.stdoutBytes,
          stderrBytes: this.stderrBytes,
          truncated,
          timedOut: this.job.timedOut,
          cancelled: this.job.cancelled,
        },
        errCode,
      )
    })
    if (this.params.signal) {
      const onAbort = (): void => this.cancel()
      if (this.params.signal.aborted) onAbort()
      else {
        this.params.signal.addEventListener('abort', onAbort, { once: true })
        this.cleanupAbort = () => this.params.signal?.removeEventListener('abort', onAbort)
      }
    }
    if (child.pid) {
      this.cancelTimeout = clock.setTimeout(() => {
        this.job = { ...this.job, timedOut: true }
        this.kill()
        this.cancelFallback = clock.setTimeout(() => {
          void this.finish(
            {
              status: 'timed_out',
              exitCode: null,
              stdoutSummary: '',
              stderrSummary: 'timeout: process did not exit after kill',
              stdoutBytes: this.stdoutBytes,
              stderrBytes: this.stderrBytes,
              timedOut: true,
              truncated: false,
              cancelled: false,
            },
            'PSTACK_SCRIPT_TIMEOUT',
          )
        }, SCRIPT_KILL_GRACE_MS + 3000)
      }, this.params.baseJob.timeoutMs)
    }
  }

  /** 用户取消：标记 cancelled 并终止进程树。 */
  cancel(): void {
    if (this.settled) return
    this.job = { ...this.job, cancelled: true }
    this.kill()
  }

  private kill(): void {
    if (!this.handle) return
    try {
      this.deps.proc.killTree(this.handle)
    } catch {
      /* 进程可能已退出 */
    }
  }

  private onData(which: 'stdout' | 'stderr', chunk: Uint8Array): void {
    const store = which === 'stdout' ? this.stdoutChunks : this.stderrChunks
    const current = which === 'stdout' ? this.stdoutBytes : this.stderrBytes
    const remaining = SCRIPT_OUTPUT_LIMIT_BYTES - current
    if (remaining > 0) store.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining))
    if (which === 'stdout') this.stdoutBytes += chunk.length
    else this.stderrBytes += chunk.length
    if ((which === 'stdout' ? this.stdoutBytes : this.stderrBytes) > SCRIPT_OUTPUT_LIMIT_BYTES && !this.limitExceeded) {
      this.limitExceeded = true
      this.kill()
    }
  }

  private async finish(patch: Partial<ScriptJob>, errCode?: PstackCode): Promise<void> {
    if (this.finishing || this.settled) return
    this.finishing = true
    this.cancelTimeout?.()
    this.cancelFallback?.()
    this.cleanupAbort?.()
    const endedAt = this.deps.clock.now()
    const finalJob: ScriptJob = {
      ...this.job,
      ...patch,
      endedAt,
      durationMs: endedAt - this.params.baseJob.startedAt,
      ...(errCode ? { errorCode: errCode } : {}),
    }
    if (this.params.scratchSubdir) {
      try {
        const arts: { name: string; bytes: number }[] = []
        const list = await this.deps.files.listDir(this.params.scratchSubdir)
        for (const e of list.slice(0, 20)) if (e.isFile) arts.push({ name: e.name, bytes: e.size })
        if (arts.length) finalJob.artifacts = arts
      } catch {
        /* 产物列举失败不影响终态 */
      }
    }
    this.job = finalJob
    this.settled = true
    try {
      this.deps.onSettled(finalJob)
    } catch {
      /* 上层回调失败不影响 done 兑现 */
    }
    this.resolveDone(finalJob)
  }
}

function concatText(chunks: readonly Uint8Array[]): string {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.length
  }
  return new TextDecoder().decode(merged)
}

function shortError(e: unknown): string {
  return redactText(e instanceof Error ? e.message : String(e)).slice(0, 500)
}
