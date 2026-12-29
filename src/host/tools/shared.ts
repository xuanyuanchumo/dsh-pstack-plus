/** 工具公共定义：统一输出 schema（text + 任意 JSON 数据）、错误结果不抛出、effect 清理注册。 */
import { compactJson } from '../../shared/util.js'
import { redactText, truncateBytes } from '../../shared/util.js'
import type { Result } from '../../shared/errors.js'
import type { HostToolService } from '../adapters/types.js'
import { registerEffect } from '../effect.js'

export const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: { text: { type: 'string' }, ok: { type: 'boolean' } },
  additionalProperties: true,
} as const

export interface ToolExecContext {
  agent?: Record<string, unknown>
  signal?: AbortSignal
  cwd?: string
  session?: Record<string, unknown>
}

export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
  readOnly?: boolean
  execute(args: Record<string, unknown>, exec: ToolExecContext): Promise<Record<string, unknown>>
}

export function toolOk(text: string, data?: Record<string, unknown>): Record<string, unknown> {
  return { ok: true, text, ...data }
}

export function toolFail(r: Extract<Result<unknown>, { ok: false }>): Record<string, unknown> {
  const text = `[${r.code}] ${r.message}\n提示：${r.hint}${r.correlationId ? `\n关联 ID：${r.correlationId}` : ''}`
  return {
    ok: false,
    code: r.code,
    message: r.message,
    hint: r.hint,
    ...(r.correlationId ? { correlationId: r.correlationId } : {}),
    ...(r.details !== undefined ? { details: r.details } : {}),
    text,
  }
}

export function toolFailCode(code: string, message: string, hint: string): Record<string, unknown> {
  return { ok: false, code, message, hint, text: `[${code}] ${message}\n提示：${hint}` }
}

export function toolError(e: unknown): Record<string, unknown> {
  const message = truncateBytes(redactText(e instanceof Error ? e.message : String(e)), 400).text
  return toolFailCode('PSTACK_INTERNAL', message || '工具执行异常', '复制错误信息查看 /pstack-doctor 或插件日志')
}

/** 将 ToolSpec 转为宿主 tools.register 定义。 */
export function toHostTool(spec: ToolSpec): Record<string, unknown> {
  const def: Record<string, unknown> = {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> => {
        const text =
          value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string'
            ? (value as { text: string }).text
            : JSON.stringify(value ?? {})
        return [{ type: 'text', text }]
      },
    },
    execute: async (args: unknown, exec: unknown): Promise<Record<string, unknown>> => {
      const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
      const safeExec = (exec && typeof exec === 'object' ? exec : {}) as ToolExecContext
      try {
        const out = await spec.execute(safeArgs, safeExec)
        const safe = (out && typeof out === 'object' && !Array.isArray(out) ? compactJson(out) : {}) as Record<string, unknown>
        if (typeof safe.text !== 'string') safe.text = JSON.stringify(safe)
        return safe
      } catch (e) {
        return compactJson(toolError(e)) as Record<string, unknown>
      }
    },
  }
  // 宿主契约：isConcurrencySafe 是纯同步谓词函数 (args)=>boolean，而非布尔字段。
  if (spec.readOnly) def.isConcurrencySafe = () => true
  return def
}

/** 低于宿主下限进入只读降级：仅放行 readOnly 工具，其余在注册前包一层确定性拒绝。 */
export function guardToolSpecsForReadOnly(specs: ToolSpec[], reason: string): ToolSpec[] {
  return specs.map((spec) => {
    if (spec.readOnly) return spec
    return {
      ...spec,
      async execute() {
        return toolFailCode('PSTACK_HOST_UNSUPPORTED', reason, '升级 DSH 到 ≥0.3.0-rc.5；只读工具/面板/诊断仍可使用')
      },
    }
  })
}

/** 注册一组工具（经 ctx.effect 自动清理；逐项隔离失败，避免单个坏 schema 拖垮其余工具）。 */
export function registerToolSpecs(
  tools: HostToolService | undefined,
  specs: ToolSpec[],
  ctx: unknown,
  onError?: (name: string) => void,
): number {
  if (!tools || typeof tools.register !== 'function') return 0
  let registered = 0
  for (const spec of specs) {
    let ok = false
    registerEffect(
      ctx,
      () => {
        const r = tools.register(toHostTool(spec))
        ok = true
        return r
      },
      `pstack: tool ${spec.name}`,
    )
    if (ok) registered++
    else onError?.(spec.name)
  }
  return registered
}
