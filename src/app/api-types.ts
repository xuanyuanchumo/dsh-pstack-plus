/** 面板数据 API 的类型契约（与 HTTP 框架、路由实现解耦）。 */
import type { PresetStatusSnapshot, RelayEnvelope } from './ports.js'
import type { RoleService } from './role-service.js'
import type { ModelCatalogService } from './model-catalog.js'
import type { SkillCatalog } from './skill-catalog.js'
import type { WorkflowService } from './workflow-service.js'
import type { ScriptService } from './script-service.js'
import type { DoctorService } from './doctor-service.js'

export interface ApiRequest {
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}

export interface ApiResponse {
  status: number
  envelope: RelayEnvelope
  headers?: Record<string, string>
}

export interface ApiDeps {
  roles: RoleService
  catalog: ModelCatalogService
  skills: SkillCatalog
  workflow: WorkflowService
  scripts: ScriptService
  doctor: DoctorService
  observability: {
    snapshot(): unknown
    recentLogs(limit?: number): unknown[]
    recentErrors(limit?: number): unknown[]
    countersSnapshot(): Record<string, number>
    recordError(code: string, correlationId: string, message: string, context?: string): unknown
    flush(): Promise<void>
  }
  settings: () => {
    skillsEnabled: boolean
    skillsRank: number
    rolesEnabled: boolean
    delegate: { enabled: boolean; maxActivePerParent: number; maxDepth: number; defaultAgentPreset: string }
    workflow: {
      enabled: boolean
      defaultMode: 'off' | 'on'
      restrictNativeTools: boolean
      maxRemindersPerSession: number
      firstTurns: number
      firstUsagePercent: number
      intervalTurns: number
    }
    scripts: { enabled: boolean; timeoutMs: number; allow?: string[] | null; cwdRoots?: string[] }
    uiEnabled: boolean
    logLevel: string
    degradeOnCatalogFailure: boolean
  }
  host: {
    version: string
    nodeVersion: string
    presetsRegistered: string[]
    storage: string
    storageBackend?: 'storageDomain' | 'file-fallback'
    mode: 'ok' | 'readonly'
    reason?: string
    capabilities?: Record<string, boolean>
    toolRestriction?: unknown
  }
  pluginRoot: string
  presetStatus?: () => PresetStatusSnapshot
}
