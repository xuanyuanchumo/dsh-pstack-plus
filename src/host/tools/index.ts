/** 工具注册汇总：按 tools 服务可用性动态注册 7 个 pstack_* 工具。 */
import type { HostToolService } from '../adapters/types.js'
import type { RoleService } from '../../app/role-service.js'
import type { ModelCatalogService } from '../../app/model-catalog.js'
import type { DelegationService } from '../../app/delegation-service.js'
import type { WorkflowService } from '../../app/workflow-service.js'
import type { ScriptService } from '../../app/script-service.js'
import type { Settings } from '../../app/ports.js'
import { guardToolSpecsForReadOnly, registerToolSpecs, type ToolSpec } from './shared.js'
import { createRoleTools } from './roles-tools.js'
import { createDelegateTools } from './delegate-tools.js'
import { createScriptTool } from './script-tool.js'

export interface ToolDeps {
  tools: HostToolService | undefined
  ctx: unknown
  roles: RoleService
  catalog: ModelCatalogService
  delegation: DelegationService
  workflow: WorkflowService
  scripts: ScriptService
  settings: () => Settings
  /** 只读降级原因（宿主低于 HOST_FLOOR）；undefined 表示正常模式。 */
  readOnlyReason?: () => string | undefined
  onError?: (name: string) => void
}

export const TOOL_NAMES = [
  'pstack_setup',
  'pstack_roles',
  'pstack_models',
  'pstack_subagent',
  'pstack_interrupt',
  'pstack_script',
  'pstack_status',
] as const

export function buildToolSpecs(deps: Omit<ToolDeps, 'tools' | 'ctx'>): ToolSpec[] {
  return [
    ...createRoleTools({ roles: deps.roles, catalog: deps.catalog }),
    ...createDelegateTools({
      delegation: deps.delegation,
      workflow: deps.workflow,
      roles: deps.roles,
      catalog: deps.catalog,
      scripts: deps.scripts,
      settings: deps.settings,
    }),
    ...createScriptTool({ scripts: deps.scripts }),
  ]
}

export function registerAllTools(deps: ToolDeps): number {
  if (!deps.tools) return 0
  const reason = deps.readOnlyReason?.()
  const specs = buildToolSpecs(deps)
  return registerToolSpecs(deps.tools, reason ? guardToolSpecsForReadOnly(specs, reason) : specs, deps.ctx, deps.onError)
}
