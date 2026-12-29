export interface ApiError {
  code: string
  message: string
  hint: string
  correlationId?: string
}
export interface Envelope<T> {
  ok: boolean
  data?: T
  error?: ApiError
  revision?: string
}

export interface HostSummary {
  version: string
  nodeVersion: string
  presetsRegistered: string[]
  storage: string
  storageBackend?: 'storageDomain' | 'file-fallback'
  mode: 'ok' | 'readonly'
  reason?: string
  capabilities?: Record<string, boolean>
}
export interface PstackSummary {
  plugin: {
    id: string
    version: string
    license?: string
    upstream?: unknown
    repository?: {
      owner: string
      url: string
      ownerUrl: string
      releasesUrl: string
      issuesUrl: string
      releaseTarballUrl?: string
    }
  }
  host: HostSummary
  mode: { overall: 'ok' | 'readonly'; reason?: string }
  settings: Record<string, unknown>
  workflow: {
    enabled: boolean
    defaultMode: string
    maxRemindersPerSession: number
    checkpoint: { firstTurns: number; firstUsagePercent: number; intervalTurns: number }
  }
  roles: {
    revision: string
    source: string
    readOnly: boolean
    configured: number
    total: number
    problemRoles: number
    degradedRoles: number
    budget: string
    backupAvailable: boolean
    lastCorruption?: string
  }
  catalog: {
    ok: boolean
    providers: number
    failedProviders: string[]
    models: number
    policyMode: string
    defaultRoute: { provider: string; model: string } | null
    fetchedAt: number
  }
  skills: { enabled: boolean; total: number; available: number; modelInvocable: number; compiledHash: string; error: string | null }
  scripts: { enabled: boolean; recentJobs: ScriptJob[]; activeJobs: number }
  presets: {
    registered: string[]
    delegate?: {
      provider: string | null
      strategy: 'native' | 'prompt-fallback' | 'mixed'
      nativePresets: string[]
      promptFallbackPresets: string[]
      reason: string
    }
  }
  recentErrors: Array<{ ts: string; code: string; correlationId: string; message: string }>
  counters: Record<string, number>
}

export interface RoleDef {
  key: string
  id: string
  panel: boolean
  zh: string
  en?: string
  description?: string
}
export interface RouteRef {
  provider: string
  model: string
  effort?: string
}
export interface ResolvedRole {
  role: string
  id: string
  panel: boolean
  configured: boolean
  configuredText: string
  budget: string
  via: string
  degraded: boolean
  effective: string[]
  selectedIndex: number
  problems: Array<{ code: string; message: string; hint: string; index?: number; suggestions?: string[] }>
}
export interface RolesPayload {
  revision: string
  doc: {
    schemaVersion: number
    budget: string
    roles: Record<string, { entries: Array<'inherit-parent' | 'auto' | RouteRef> }>
    updatedAt?: string
    updatedBy?: string
  }
  readOnly: boolean
  source: string
  exists: boolean
  backupAvailable: boolean
  lastCorruption?: string
  resolved: { budget: string; policyMode: string; defaultRoute?: RouteRef; catalogOk: boolean; roles: ResolvedRole[] }
  schema: { roleDefs: RoleDef[]; budgets: string[]; panelMax: number; singleMax: number }
}
export interface CatalogRoute {
  provider: string
  providerName: string
  model: string
  name?: string
  vendor?: string
  efforts: string[]
  defaultEffort?: string
  effortsKnown: boolean
  policyAllowed: boolean
  isDefault: boolean
}
export interface CatalogPayload {
  generatedAt: number
  ok: boolean
  degraded: boolean
  policyMode: string
  defaultRoute?: RouteRef
  routes: CatalogRoute[]
  errors: Array<{ provider: string; message: string }>
}
export interface SkillItem {
  name: string
  description: string
  category: string
  modelInvocable: boolean
  userInvocable: boolean
  playbookCount: number
  hasScripts: boolean
  available: boolean
}
export interface SkillsPayload {
  skills: SkillItem[]
  error: string | null
  compiledHash: string
  enabled: boolean
}
export interface SkillDetail {
  name: string
  description: string
  content: string
  path?: string
  metadata?: Record<string, unknown>
}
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
export interface ScriptJob {
  jobId: string
  scriptId: string
  status: string
  startedAt: number
  endedAt?: number
  durationMs?: number
  exitCode: number | null
  stdoutSummary: string
  stderrSummary: string
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
  errorCode?: string
}
export interface MetricsPayload {
  metrics: Record<string, unknown>
  logs: Array<{ ts: string; level: string; msg: string; fields?: Record<string, unknown> }>
  errors: Array<{ ts: string; code: string; correlationId: string; message: string }>
  jobs: ScriptJob[]
  scripts: Array<{ id: string; title: string; description: string; risk: string }>
}
export interface WorkflowState {
  mode: 'on' | 'off'
  remindersUsed: number
  checkpoints: number
  lastReminderTurn?: number
  compactPending?: boolean
}
