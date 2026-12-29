/**
 * models.json 数据模型：结构、独立校验、v1→v2 迁移与意图合并（10 §2/§5）。
 * 纯函数零 IO。
 */
import {
  BUDGETS,
  CONFIG_SCHEMA_VERSION,
  EFFORTS,
  MAX_PANEL_ENTRIES,
  ROLE_KEYS,
  isAlias,
  type Budget,
  type Effort,
} from '../../shared/constants.js'
import { fail, ok, type Result } from '../../shared/errors.js'
import { findRole, isPanelRole, type RoleEntry, type RoleValue } from '../roles/resolve.js'

const UPDATED_BY = ['ui', 'tool', 'command', 'migration', 'setup-skill']

export interface ModelsDocument {
  schemaVersion: 2
  budget: Budget
  updatedAt?: string
  updatedBy?: string
  roles: Record<string, RoleValue>
  extensions: Record<string, unknown>
}

export interface DocProblem {
  path: string
  message: string
}

export interface ParsedDocument {
  doc: ModelsDocument
  revisionSource: ModelsDocument
  migratedFrom?: number
  unsupportedVersion?: number
  recovered?: 'backup' | 'default'
  problems: DocProblem[]
}

export function defaultDocument(): ModelsDocument {
  return { schemaVersion: CONFIG_SCHEMA_VERSION, budget: 'large', roles: {}, extensions: {} }
}

function isEffortValue(v: unknown): v is Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v)
}

/** 校验 role entries；返回问题列表（不抛异常）。 */
export function validateEntries(roleKey: string, entries: unknown, path: string): DocProblem[] {
  const out: DocProblem[] = []
  if (!Array.isArray(entries)) return [{ path, message: 'entries 必须是数组' }]
  const panel = isPanelRole(roleKey)
  const max = panel ? MAX_PANEL_ENTRIES : 1
  if (entries.length === 0) out.push({ path, message: 'entries 不能为空（删除该行请从 roles 中移除该键）' })
  if (entries.length > max) out.push({ path, message: `${panel ? '面板' : '单值'}角色最多 ${max} 项，实际 ${entries.length} 项` })
  entries.forEach((e, i) => {
    const p = `${path}[${i}]`
    if (isAlias(e)) return
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      out.push({ path: p, message: '条目必须是 inherit-parent | auto | {provider, model, effort?}' })
      return
    }
    const r = e as Record<string, unknown>
    for (const key of Object.keys(r)) {
      if (!['provider', 'model', 'effort'].includes(key)) out.push({ path: `${p}.${key}`, message: `未知字段 "${key}"` })
    }
    if (typeof r.provider !== 'string' || r.provider.trim() === '')
      out.push({ path: `${p}.provider`, message: 'provider 必须是非空字符串' })
    else if (r.provider.includes('/')) out.push({ path: `${p}.provider`, message: 'provider 不应包含 "/"（provider 与 model 分开填写）' })
    if (typeof r.model !== 'string' || r.model.trim() === '') out.push({ path: `${p}.model`, message: 'model 必须是非空字符串' })
    if (r.effort !== undefined && !isEffortValue(r.effort)) out.push({ path: `${p}.effort`, message: `effort 必须是 ${EFFORTS.join('|')}` })
  })
  return out
}

/** 独立校验整个文档（不依赖宿主）。 */
export function validateModelsDocument(doc: unknown): { ok: boolean; problems: DocProblem[] } {
  const problems: DocProblem[] = []
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    return { ok: false, problems: [{ path: '$', message: '文档必须是 JSON 对象' }] }
  const d = doc as Record<string, unknown>
  if (d.schemaVersion !== CONFIG_SCHEMA_VERSION)
    problems.push({ path: 'schemaVersion', message: `仅支持 schemaVersion ${CONFIG_SCHEMA_VERSION}` })
  if (!BUDGETS.includes(d.budget as Budget)) problems.push({ path: 'budget', message: `budget 必须是 ${BUDGETS.join('|')}` })
  if (d.updatedAt !== undefined && (typeof d.updatedAt !== 'string' || Number.isNaN(Date.parse(d.updatedAt))))
    problems.push({ path: 'updatedAt', message: 'updatedAt 必须是 ISO 时间字符串' })
  if (d.updatedBy !== undefined && (typeof d.updatedBy !== 'string' || !UPDATED_BY.includes(d.updatedBy))) {
    problems.push({ path: 'updatedBy', message: 'updatedBy 枚举不合法' })
  }
  if (!d.roles || typeof d.roles !== 'object' || Array.isArray(d.roles)) {
    problems.push({ path: 'roles', message: 'roles 必须是对象' })
  } else {
    const seen = new Set<string>()
    for (const [key, val] of Object.entries(d.roles as Record<string, unknown>)) {
      const def = findRole(key)
      if (!def) {
        problems.push({ path: `roles.${key}`, message: `未知角色 "${key}"` })
        continue
      }
      if (seen.has(def.key)) problems.push({ path: `roles.${key}`, message: `角色重复（规范化后为 "${def.key}"）` })
      seen.add(def.key)
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        problems.push({ path: `roles.${key}`, message: '值必须是 {entries: [...]}' })
        continue
      }
      const v = val as Record<string, unknown>
      for (const k of Object.keys(v)) if (k !== 'entries') problems.push({ path: `roles.${key}.${k}`, message: `未知字段 "${k}"` })
      problems.push(...validateEntries(def.key, v.entries, `roles.${key}.entries`))
    }
  }
  if (d.extensions !== undefined && (typeof d.extensions !== 'object' || Array.isArray(d.extensions) || d.extensions === null)) {
    problems.push({ path: 'extensions', message: 'extensions 必须是对象' })
  }
  return { ok: problems.length === 0, problems }
}

/** 规范化文档：未知角色移入 extensions.unknownRoles（防止升级回退丢配置），角色键归一为规范 key。 */
export function normalizeDocument(doc: ModelsDocument): ModelsDocument {
  const roles: Record<string, RoleValue> = {}
  const unknown: Record<string, unknown> = { ...doc.extensions }
  const unknownRoles: Record<string, unknown> = { ...(unknown.unknownRoles as Record<string, unknown> | undefined) }
  for (const [key, val] of Object.entries(doc.roles ?? {})) {
    const def = findRole(key)
    if (!def || !val || !Array.isArray(val.entries)) {
      unknownRoles[key] = val
      continue
    }
    roles[def.key] = {
      entries: val.entries.map((e) =>
        isAlias(e) ? e : { provider: e.provider.trim(), model: e.model.trim(), ...(e.effort ? { effort: e.effort } : {}) },
      ),
    }
  }
  if (Object.keys(unknownRoles).length) unknown.unknownRoles = unknownRoles
  else delete unknown.unknownRoles
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    budget: doc.budget,
    ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
    ...(doc.updatedBy ? { updatedBy: doc.updatedBy } : {}),
    roles,
    extensions: unknown,
  }
}

/** v1（扁平角色表）→ v2；对已是 v2 的文档为恒等（幂等）。 */
export function migrateV1toV2(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const d = raw as Record<string, unknown>
  if (d.schemaVersion !== 1) return raw
  const rolesOut: Record<string, unknown> = {}
  for (const [key, val] of Object.entries((d.roles as Record<string, unknown>) ?? {})) {
    if (typeof val === 'string') rolesOut[key] = { entries: [val] }
    else if (val && typeof val === 'object' && !Array.isArray(val)) {
      const v = val as Record<string, unknown>
      if (Array.isArray(v.entries)) rolesOut[key] = { entries: v.entries }
      else if (typeof v.provider === 'string' && typeof v.model === 'string') rolesOut[key] = { entries: [v] }
      else rolesOut[key] = { entries: ['inherit-parent'] }
    }
  }
  return {
    schemaVersion: 2,
    budget: d.budget ?? 'large',
    ...(d.updatedAt ? { updatedAt: d.updatedAt } : {}),
    updatedBy: 'migration',
    roles: rolesOut,
    extensions: (d.extensions as Record<string, unknown>) ?? {},
  }
}

export interface ParseOutcome {
  doc: ModelsDocument
  migratedFrom?: number
  unsupportedVersion?: number
  problems: DocProblem[]
}

/** 解析 JSON 文本：支持 v1 迁移；未来版本（>2）标记 unsupported 只读。 */
export function parseModelsDocument(text: string): ParseOutcome {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return { doc: defaultDocument(), problems: [{ path: '$', message: `JSON 解析失败：${(e as Error).message}` }] }
  }
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const version = typeof obj.schemaVersion === 'number' ? obj.schemaVersion : 0
  if (version > CONFIG_SCHEMA_VERSION) {
    return {
      doc: defaultDocument(),
      unsupportedVersion: version,
      problems: [{ path: 'schemaVersion', message: `配置版本 v${version} 高于当前支持的 v${CONFIG_SCHEMA_VERSION}，已只读` }],
    }
  }
  let migratedFrom: number | undefined
  let candidate = raw
  if (version === 1) {
    candidate = migrateV1toV2(raw)
    migratedFrom = 1
  } else if (version === 0) {
    // 无 schemaVersion：若是早期无版本 doc 则视为 v1 尝试迁移
    candidate = migrateV1toV2({ ...obj, schemaVersion: 1 })
    migratedFrom = 0
  }
  const validated = validateModelsDocument(candidate)
  if (!validated.ok) return { doc: defaultDocument(), problems: validated.problems }
  const doc = normalizeDocument(candidate as ModelsDocument)
  return { doc, ...(migratedFrom !== undefined ? { migratedFrom } : {}), problems: [] }
}

export type SetupIntent =
  | { action: 'set_roles'; roles: Record<string, RoleEntry[]>; budget?: Budget }
  | { action: 'set_budget'; budget: Budget }
  | { action: 'reset'; role?: string }

export interface IntentOutcome {
  doc: ModelsDocument
  changed: string[]
}

/** 应用 pstack_setup 意图；不做 IO。空 entries 等价删除该行。 */
export function applyIntent(current: ModelsDocument, intent: SetupIntent): Result<IntentOutcome> {
  const next: ModelsDocument = {
    ...current,
    roles: Object.fromEntries(Object.entries(current.roles).map(([k, v]) => [k, { entries: [...v.entries] }])),
    extensions: { ...current.extensions },
  }
  const changed: string[] = []
  const applyBudget = (b: unknown): Result<'ok'> => {
    if (!BUDGETS.includes(b as Budget)) return fail('PSTACK_ARG_INVALID', undefined, `budget 必须是 ${BUDGETS.join('|')}`)
    if (next.budget !== b) {
      next.budget = b as Budget
      changed.push('budget')
    }
    return ok('ok')
  }
  if (intent.action === 'set_budget') {
    const r = applyBudget(intent.budget)
    return r.ok ? ok({ doc: next, changed }) : r
  }
  if (intent.action === 'reset') {
    if (intent.role !== undefined) {
      const def = findRole(intent.role)
      if (!def) return fail('PSTACK_ROLE_UNKNOWN', undefined, `"${intent.role}"`)
      if (def.key in next.roles) {
        delete next.roles[def.key]
        changed.push(`roles.${def.key}`)
      }
    } else {
      const hasRoles = Object.keys(next.roles).length > 0
      next.roles = {}
      if (hasRoles) changed.push('roles.*')
      if (next.budget !== 'large') {
        next.budget = 'large'
        changed.push('budget')
      }
    }
    return ok({ doc: next, changed })
  }
  if (intent.action !== 'set_roles') return fail('PSTACK_ARG_INVALID', undefined, '未知 action')
  if (!intent.roles || typeof intent.roles !== 'object' || Array.isArray(intent.roles))
    return fail('PSTACK_ARG_INVALID', undefined, 'roles 必须是映射')
  if (intent.budget !== undefined) {
    const r = applyBudget(intent.budget)
    if (!r.ok) return r
  }
  const normalizedAssignments: Record<string, RoleEntry[]> = {}
  for (const [name, entries] of Object.entries(intent.roles)) {
    const def = findRole(name)
    if (!def) return fail('PSTACK_ROLE_UNKNOWN', undefined, `"${name}"；可选：${ROLE_KEYS.join(' | ')}`)
    if (!Array.isArray(entries)) return fail('PSTACK_CFG_INVALID', undefined, `roles.${name}.entries 必须是数组`)
    if (entries.length === 0) {
      normalizedAssignments[def.key] = []
      continue
    }
    const probs = validateEntries(def.key, entries, `roles.${name}.entries`)
    if (probs.length) return fail('PSTACK_CFG_INVALID', probs, probs.map((p) => `${p.path}: ${p.message}`).join('；'))
    normalizedAssignments[def.key] = entries.map((e) =>
      isAlias(e) ? e : { provider: e.provider.trim(), model: e.model.trim(), ...(e.effort ? { effort: e.effort } : {}) },
    )
  }
  for (const [key, entries] of Object.entries(normalizedAssignments)) {
    if (entries.length === 0) {
      if (key in next.roles) {
        delete next.roles[key]
        changed.push(`roles.${key}`)
      }
    } else {
      // 规范化后内容完全一致时不记为变更，避免无意义写盘/备份与伪 diff。
      const existing = next.roles[key]?.entries
      if (existing && JSON.stringify(existing) === JSON.stringify(entries)) continue
      next.roles[key] = { entries }
      changed.push(`roles.${key}`)
    }
  }
  return ok({ doc: next, changed })
}
