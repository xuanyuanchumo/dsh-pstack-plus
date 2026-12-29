/** Doctor 诊断端口与分组检查契约（system/runtime 检查模块共用）。 */
import type { AppPaths } from './paths.js'
import type { ClockPort, DoctorCheck, FilePort, PresetStatusSnapshot, Settings } from './ports.js'
import type { RoleService } from './role-service.js'
import type { ModelCatalogService } from './model-catalog.js'
import type { SkillCatalog } from './skill-catalog.js'
import type { ScriptService } from './script-service.js'
import type { ObservabilityService } from './observability.js'
import type { WorkflowStorageStatus } from './workflow-store.js'

export interface ToolProbeResult {
  found: boolean
  path?: string
  version?: string
}

export interface ToolProbePort {
  hostVersion: string
  nodeVersion: string
  capabilities: Record<string, boolean>
  presetsRegistered: string[]
  skillsProviderRegistered: boolean
  webApiMounted: boolean
  configValid: boolean
  which(name: 'gh' | 'git' | 'node' | 'sh' | 'bun' | 'rg' | 'mise' | 'java' | 'lean'): Promise<ToolProbeResult>
  ghAuth(): Promise<{ authed: boolean; detail?: string }>
}

export interface ToolRestrictionReport {
  apiAvailable: boolean
  enabled: boolean
  agents: number
  restricted: number
  unsupported: number
  failed: number
  deniedTools: string[]
}

export interface DoctorDeps {
  files: FilePort
  clock: ClockPort
  paths: AppPaths
  settings: () => Settings
  roles: RoleService
  catalog: ModelCatalogService
  skills: SkillCatalog
  scripts: ScriptService
  observability: ObservabilityService
  probe: ToolProbePort
  toolRestriction?: () => ToolRestrictionReport
  storageStatus?: () => WorkflowStorageStatus
  presetStatus?: () => PresetStatusSnapshot
}

export type DoctorCheckOutcome = Omit<DoctorCheck, 'id' | 'title' | 'ms'>

export interface DoctorCheckDef {
  id: string
  title: string
  run(deps: DoctorDeps): Promise<DoctorCheckOutcome>
}
