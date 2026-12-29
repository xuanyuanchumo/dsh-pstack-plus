/** API 信封与入参校验纯函数（api-handler 路由粘合与 L7 单测复用）。 */
import { BUDGETS, type Budget } from '../shared/constants.js'
import { correlationId, type PstackCode, type Result } from '../shared/errors.js'
import type { RoleEntry } from '../domain/roles/resolve.js'
import { isRecord } from '../shared/util.js'
import type { ApiResponse } from './api-types.js'

const STATUS_BY_CODE: Partial<Record<PstackCode, number>> = {
  PSTACK_CFG_CONFLICT: 409,
  PSTACK_CFG_LOCKED: 409,
  PSTACK_CFG_VERSION: 409,
  PSTACK_HOST_UNSUPPORTED: 501,
  PSTACK_HOST_CAPABILITY_MISSING: 501,
  PSTACK_MODE_UNAVAILABLE: 409,
  PSTACK_CATALOG_UNAVAILABLE: 503,
  PSTACK_CFG_IO: 503,
  PSTACK_STATE_IO: 503,
  PSTACK_INTERNAL: 500,
  PSTACK_SKILL_INVALID: 500,
  PSTACK_SKILL_DRIFT: 500,
  PSTACK_DELEGATE_SPAWN_FAILED: 502,
}

export const okEnv = <T>(data: T, revision?: string, status = 200): ApiResponse => ({
  status,
  envelope: { ok: true, data, ...(revision ? { revision } : {}) },
})

export const failEnv = (code: PstackCode, message: string, hint: string, corr: string, details?: unknown): ApiResponse => {
  const status = STATUS_BY_CODE[code] ?? 400
  return {
    status,
    envelope: { ok: false, error: { code, message, hint, correlationId: corr, ...(details !== undefined ? { details } : {}) } },
  }
}

export const failFromResult = <T>(r: Extract<Result<T>, { ok: false }>): ApiResponse => {
  const corr = r.correlationId ?? correlationId()
  return failEnv(r.code, r.message, r.hint, corr, r.details)
}

const REVISION_RE = /^[0-9a-f]{8,64}$/
export function parseExpectedRevision(v: unknown): { ok: true; value?: string } | { ok: false } {
  if (v === undefined || v === null) return { ok: true }
  if (typeof v !== 'string' || !REVISION_RE.test(v)) return { ok: false }
  return { ok: true, value: v }
}

export function toBudget(v: unknown): Budget | null {
  return typeof v === 'string' && (BUDGETS as readonly string[]).includes(v) ? (v as Budget) : null
}

export function sanitizeRoleDraftRoles(v: unknown): { ok: true; roles: Record<string, RoleEntry[]> } | { ok: false; message: string } {
  if (!isRecord(v)) return { ok: false, message: 'roles 必须是对象' }
  const out: Record<string, RoleEntry[]> = {}
  for (const [k, val] of Object.entries(v)) {
    if (!Array.isArray(val)) return { ok: false, message: `roles.${k} 必须是数组` }
    out[k] = val as RoleEntry[]
  }
  return { ok: true, roles: out }
}

export function invalidRevisionEnv(): ApiResponse {
  return failEnv('PSTACK_ARG_INVALID', 'expectedRevision 格式非法', '使用服务端返回的 8–64 位十六进制 revision，或省略', correlationId())
}
