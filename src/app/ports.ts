/** 应用层端口（依赖倒置）：host 适配器实现这些最小接口，app 服务只依赖端口。 */

export interface DelegateSettings {
  enabled: boolean
  maxActivePerParent: number
  maxDepth: number
  defaultAgentPreset: string
}

export interface WorkflowSettings {
  enabled: boolean
  defaultMode: 'off' | 'on'
  /** 模式开启时通过宿主 tools.restrict 收拢原生直接委派工具（默认开；宿主不支持则 fail-soft） */
  restrictNativeTools: boolean
  maxRemindersPerSession: number
  firstTurns: number
  firstUsagePercent: number
  intervalTurns: number
}

export interface ScriptSettings {
  enabled: boolean
  timeoutMs: number
  /** null/undefined 表示全部白名单脚本 */
  allow?: string[] | null
  cwdRoots?: string[]
}

export interface Settings {
  skillsEnabled: boolean
  skillsRank: number
  rolesEnabled: boolean
  delegate: DelegateSettings
  workflow: WorkflowSettings
  scripts: ScriptSettings
  uiEnabled: boolean
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  /** 角色解析瞬态回退 inherit 时继续派发而非硬失败（仍记录 degraded） */
  degradeOnCatalogFailure: boolean
}

export interface LogFields { [key: string]: unknown }

export interface LoggerPort {
  debug(msg: string, fields?: LogFields): void
  info(msg: string, fields?: LogFields): void
  warn(msg: string, fields?: LogFields): void
  error(msg: string, fields?: LogFields): void
}

export interface FileStat { size: number; mtimeMs: number; isFile: boolean; isDirectory: boolean }
export interface DirEntry { name: string; isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number }

export interface FileLockHandle { release(): Promise<void> }

export interface RotationOptions { maxBytes: number; maxFiles: number }

export interface FilePort {
  /** 不存在返回 null；其它错误抛出 */
  readText(path: string): Promise<string | null>
  writeTextAtomic(path: string, text: string): Promise<void>
  appendText(path: string, text: string, rotation?: RotationOptions): Promise<void>
  listDir(path: string): Promise<DirEntry[]>
  stat(path: string): Promise<FileStat | null>
  remove(path: string): Promise<void>
  mkdirp(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  copyFile(from: string, to: string): Promise<void>
  realpath(path: string): Promise<string>
  acquireLock(path: string, opts: { timeoutMs: number; staleMs: number; signal?: AbortSignal }): Promise<FileLockHandle>
}

/** 时间与定时器端口：app 层不得直接使用 setTimeout/setInterval（ADR-007）。 */
export interface ClockPort {
  now(): number
  /** 返回取消函数；实现应 unref 定时器避免阻止进程退出。 */
  setTimeout(fn: () => void, ms: number): () => void
  setInterval(fn: () => void, ms: number): () => void
}

// ── 子进程端口（白名单脚本运行器使用；具体 spawn/杀进程树由 host 实现） ──────

export interface ProcessStream { on(event: 'data', cb: (chunk: Uint8Array) => void): void }
export interface ProcessHandle {
  pid?: number
  stdout: ProcessStream | null
  stderr: ProcessStream | null
  on(event: 'error', cb: (err: Error) => void): void
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): void
  kill(signal?: string): void
}
export interface ProcessPort {
  spawn(cmd: string, argv: string[], opts: { cwd: string; env: Record<string, string | undefined>; detached?: boolean; windowsHide?: boolean }): ProcessHandle
  /** 尽力终止进程树（Windows taskkill /T /F；POSIX 进程组 TERM→KILL）。 */
  killTree(proc: ProcessHandle): void
}

// ── 模型目录 / 宿主策略端口 ────────────────────────────────────────────────

export interface RawModelInfo { id: string; name?: string; description?: string; vendor?: string }
export interface RawModelDetail { efforts: string[]; defaultEffort?: string; vendor?: string; contextWindow?: number }

export interface CatalogPort {
  available(): boolean
  policy(): Promise<{
    allowedRoutes?: { provider: string; model: string; effort?: string }[]
    defaultRoute?: { provider: string; model: string }
  }>
  providers(): Promise<{ id: string; name: string }[]>
  models(providerId: string, signal?: AbortSignal): Promise<RawModelInfo[]>
  /** resolveModelInfo：未知/失败返回抛错（由 ModelCatalogService 处理） */
  detail(providerId: string, modelId: string, signal?: AbortSignal): Promise<RawModelDetail>
}

// ── 提示词/文本端口（工作流提醒 / 预置插件） ────────────────────────────────

export interface PromptPort {
  readSkillPrompt(name: string): Promise<string | null>
}

// ── 子代理端口 ─────────────────────────────────────────────────────────────

export interface SpawnRequest {
  parentAgent: unknown
  parentSessionId: string
  prompt: string
  agentPreset: string
  agentOptions?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number }
  label: string
  maxDepth?: number
  signal?: AbortSignal
}

export interface SpawnHandle {
  childId?: string
  runId?: string
  result: Promise<SpawnResult>
}

export type SpawnResult =
  | { ok: true; output?: unknown; summary?: string; stopReason?: string }
  | { ok: false; code?: string; message: string; stopReason?: string; cancelled?: boolean }

export interface CapacityInfo { limit: number; active?: number }

export interface SubagentPort {
  available(): boolean
  capacityOf(parentAgent: unknown): CapacityInfo | undefined
  start(req: SpawnRequest): Promise<SpawnHandle>
  interrupt(childId: string, parentAgent: unknown): Promise<boolean>
}

// ── 命令/工具返回 ───────────────────────────────────────────────────────────

export interface DoctorCheck {
  id: string
  status: 'ok' | 'warn' | 'fail' | 'skipped'
  title: string
  detail: string
  hint?: string
  ms?: number
}

export interface DoctorReport {
  overall: 'ok' | 'degraded' | 'fail'
  generatedAt: number
  host: { version: string; capabilities: Record<string, boolean>; dshHome: string }
  checks: DoctorCheck[]
}

export interface RelayEnvelope<T = unknown> {
  ok: boolean
  data?: T
  error?: { code: string; message: string; hint: string; correlationId?: string; details?: unknown }
  revision?: string
  meta?: Record<string, unknown>
}