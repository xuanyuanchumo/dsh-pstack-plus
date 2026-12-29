/** 宿主执行上下文工具：会话 ID / cwd / 父路由 / 鸭子类型安全读取。 */
import type { ParentRoute } from '../domain/roles/resolve.js'
import type { AgentOptionsLike } from './adapters/types.js'

export type AnyRecord = Record<string, unknown>

export function isRec(v: unknown): v is AnyRecord {
  return !!v && typeof v === 'object'
}

export function getService<T = unknown>(ctx: unknown, name: string): T | undefined {
  const c = ctx as { get?: (n: string) => unknown } | undefined
  if (!c || typeof c.get !== 'function') return undefined
  try {
    const svc = c.get(name)
    return svc === null || svc === undefined ? undefined : (svc as T)
  } catch {
    return undefined
  }
}

/** 从 Tool exec 上下文安全读取会话 ID（优先 agent.session.id，其次 agent.id）。 */
export function sessionIdOf(exec: unknown): string | undefined {
  const e = exec as AnyRecord | undefined
  const agent = e?.agent as AnyRecord | undefined
  const candidates: unknown[] = [
    (agent?.session as AnyRecord | undefined)?.id,
    (agent?.session as AnyRecord | undefined)?.sessionId,
    agent?.sessionId,
    agent?.id,
    e?.sessionId,
    (e?.session as AnyRecord | undefined)?.id,
  ]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c
  return undefined
}

/** 官方约定的会话 cwd 读取顺序（git-dev-kb 验证写法，多回退不绑定内部形状）。 */
export function sessionCwdOf(exec: unknown): string | undefined {
  const e = exec as AnyRecord | undefined
  const agent = e?.agent as AnyRecord | undefined
  const candidates: unknown[] = [
    (agent?.session as AnyRecord | undefined)?.header && ((agent!.session as AnyRecord).header as AnyRecord).cwd,
    (agent?.session as AnyRecord | undefined)?.cwd,
    agent?.cwd,
    (e?.session as AnyRecord | undefined)?.header && ((e!.session as AnyRecord).header as AnyRecord).cwd,
    e?.cwd,
  ]
  for (const c of candidates) if (typeof c === 'string' && c.trim()) return c
  return undefined
}

/** 读取父代理当前生效模型路由：优先宿主 Agent.model.current()（覆盖会话内切换），回退静态 options。 */
function readAgentRoute(agent: unknown): { provider?: string; model?: string; effort?: string } | undefined {
  const a = agent as AnyRecord | undefined
  if (!a) return undefined
  const out: { provider?: string; model?: string; effort?: string } = {}
  try {
    const model = a.model as { current?: () => unknown } | undefined
    const cur = typeof model?.current === 'function' ? (model.current() as AnyRecord | undefined) : undefined
    if (cur && typeof cur.provider === 'string' && cur.provider) out.provider = cur.provider
    if (cur && typeof cur.model === 'string' && cur.model) out.model = cur.model
    if (cur && typeof cur.reasoningEffort === 'string' && cur.reasoningEffort) out.effort = cur.reasoningEffort
  } catch {
    /* 宿主无 model 访问器或切换中 → 回退 options */
  }
  const options = a.options as AnyRecord | undefined
  if (options) {
    if (!out.provider && typeof options.provider === 'string' && options.provider) out.provider = options.provider
    if (!out.model && typeof options.model === 'string' && options.model) out.model = options.model
    if (!out.effort && typeof options.reasoningEffort === 'string' && options.reasoningEffort) out.effort = options.reasoningEffort
  }
  return out.provider || out.model || out.effort ? out : undefined
}

/** 父代理的模型路由（当前生效选择 provider/model/reasoningEffort）。 */
export function parentRouteOf(agent: unknown): ParentRoute | undefined {
  const r = readAgentRoute(agent)
  if (!r) return undefined
  return {
    ...(r.provider ? { provider: r.provider } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
  }
}

/** 父代理 AgentOptions → 子代理 agentOptions 覆盖（仅透传已定义字段）。 */
export function agentOptionsOf(agent: unknown): AgentOptionsLike | undefined {
  const r = readAgentRoute(agent)
  if (!r) return undefined
  const out: AgentOptionsLike = {}
  if (r.provider) out.provider = r.provider
  if (r.model) out.model = r.model
  if (r.effort) out.reasoningEffort = r.effort
  return Object.keys(out).length ? out : undefined
}

/** 截断一行的摘要文本（工具返回用）。 */
export function oneLine(text: string, max = 500): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

/** 将错误对象映射为可读消息（不泄漏堆栈/密钥）。 */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  try {
    return typeof e === 'string' ? e : JSON.stringify(e)
  } catch {
    return String(e)
  }
}
