/** 宿主适配器内部共享类型（对宿主对象的鸭子类型最小约束，避免静态绑定宿主内部包类型）。 */

export interface AgentOptionsLike {
  provider?: string
  model?: string
  reasoningEffort?: string
}

export interface HostAgentLike {
  id?: string
  options?: AgentOptionsLike
  session?: { id?: string; cwd?: string; header?: { cwd?: string } }
}

export interface HostToolExecLike {
  agent?: HostAgentLike
  signal?: AbortSignal
  cwd?: string
  session?: { id?: string; header?: { cwd?: string } }
}

export interface HostToolService {
  register(definition: Record<string, unknown>): unknown
}

export interface HostCommandService {
  register(definition: Record<string, unknown>): unknown
}

export interface HostSkillService {
  registerProvider(factory: (control: unknown) => unknown): unknown
}

export interface HostSystemPromptService {
  context(contribution: Record<string, unknown>): unknown
  section?(contribution: Record<string, unknown>): unknown
}

export interface HostWebServerService {
  register(route: Record<string, unknown>): () => void
}

export interface HostSubagentService {
  startActivation(spec: Record<string, unknown>): Promise<Record<string, unknown>>
  capacityOf?(agent: unknown): { running: number; limit: number } | undefined
  interrupt?(targetSessionId: string, authority: Record<string, unknown>): void
  getProvider?(name: string): Record<string, unknown> | undefined
  namesOf?(agent: unknown): unknown
  listDescendants?(agent: unknown, signal?: AbortSignal): Promise<unknown>
}

export interface HostLlmService {
  listProviders(): Promise<Array<{ id: string; name?: string }>>
  listModels(providerId: string, signal?: AbortSignal): Promise<Array<{ id: string; name?: string; description?: string; vendor?: string }>>
  resolveModelInfo(
    providerId: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<{
    id?: string
    name?: string
    vendor?: string
    reasoning?: { efforts?: Array<{ id?: string; name?: string }>; defaultEffort?: string }
    context?: { contextWindow?: number }
  }>
}

export interface HostSubagentModelSelectionService {
  allowedRoutes?(): Array<{ provider: string; model: string; effort?: string }> | undefined
  defaultRoute?(): { provider: string; model: string } | undefined
}
