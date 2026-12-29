/** 脚本运行器公开数据类型（app 内部共享，零 IO）。 */
import type { PstackCode } from '../shared/errors.js'

export type ScriptStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'limit_exceeded'

export interface ScriptArtifact {
  name: string
  bytes: number
}

export interface ScriptJob {
  jobId: string
  scriptId: string
  status: ScriptStatus
  startedAt: number
  endedAt?: number
  durationMs?: number
  exitCode: number | null
  signal?: string | null
  stdoutSummary: string
  stderrSummary: string
  stdoutBytes: number
  stderrBytes: number
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
  errorCode?: PstackCode
  correlationId: string
  timeoutMs: number
  background: boolean
  artifacts?: ScriptArtifact[]
}

export interface RunScriptInput {
  script: string
  args?: unknown
  cwd?: string
  timeoutMs?: number
  background?: boolean
  signal?: AbortSignal
  sessionId?: string
}
