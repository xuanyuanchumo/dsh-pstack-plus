/** 插件配置归一化（无 schemastery 运行时依赖；校验失败回退默认并记录 warning）。 */
import { DELEGATE_PRESET_NAMES, SCRIPT_DEFAULT_TIMEOUT_MS, SCRIPT_MAX_TIMEOUT_MS } from '../shared/constants.js'
import { clamp, isRecord } from '../shared/util.js'
import type { Settings } from './ports.js'

export function defaultSettings(): Settings {
  return {
    skillsEnabled: true,
    skillsRank: 600,
    rolesEnabled: true,
    delegate: { enabled: true, maxActivePerParent: 6, maxDepth: 2, defaultAgentPreset: 'general' },
    workflow: {
      enabled: true,
      defaultMode: 'off',
      restrictNativeTools: true,
      maxRemindersPerSession: 8,
      firstTurns: 6,
      firstUsagePercent: 35,
      intervalTurns: 4,
    },
    scripts: { enabled: true, timeoutMs: SCRIPT_DEFAULT_TIMEOUT_MS, allow: null },
    uiEnabled: true,
    logLevel: 'info',
    degradeOnCatalogFailure: true,
  }
}

function bool(obj: Record<string, unknown>, key: string, fallback: boolean, warn: string[]): boolean {
  const v = obj[key]
  if (v === undefined) return fallback
  if (typeof v === 'boolean') return v
  warn.push(`${key} 应为布尔值，已回退默认 ${fallback}`)
  return fallback
}

function num(obj: Record<string, unknown>, key: string, fallback: number, min: number, max: number, warn: string[]): number {
  const v = obj[key]
  if (v === undefined) return fallback
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : NaN
  if (!Number.isFinite(n)) {
    warn.push(`${key} 应为数字，已回退默认 ${fallback}`)
    return fallback
  }
  const c = clamp(n, min, max)
  if (c !== n) warn.push(`${key}=${n} 超出范围 ${min}..${max}，已钳制为 ${c}`)
  return c
}

function objOf(raw: Record<string, unknown>, key: string, warn: string[]): Record<string, unknown> {
  const v = raw[key]
  if (v === undefined) return {}
  if (isRecord(v)) return v
  warn.push(`${key} 应为对象，已使用默认配置`)
  return {}
}

export interface SettingsNormalization {
  settings: Settings
  warnings: string[]
}

function describeInvalid(v: unknown): string {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v)
  return Array.isArray(v) ? 'array' : typeof v
}

/** 将宿主传入的原始配置规范化为 Settings（永不抛出）。 */
export function normalizeSettings(raw: unknown): SettingsNormalization {
  const warnings: string[] = []
  const base = defaultSettings()
  if (raw !== undefined && !isRecord(raw)) {
    warnings.push('插件配置根应为对象，已使用全部默认值')
    return { settings: base, warnings }
  }
  const r = isRecord(raw) ? raw : {}
  const skills = objOf(r, 'skills', warnings)
  const roles = objOf(r, 'roles', warnings)
  const delegate = objOf(r, 'delegate', warnings)
  const workflow = objOf(r, 'workflow', warnings)
  const scripts = objOf(r, 'scripts', warnings)
  const ui = objOf(r, 'ui', warnings)

  const presetRaw = delegate.defaultAgentPreset
  let defaultAgentPreset = base.delegate.defaultAgentPreset
  if (presetRaw !== undefined) {
    if (typeof presetRaw === 'string' && (DELEGATE_PRESET_NAMES as readonly string[]).includes(presetRaw)) defaultAgentPreset = presetRaw
    else warnings.push(`delegate.defaultAgentPreset=${describeInvalid(presetRaw)} 不在允许列表，已回退 general`)
  }
  const defMode = workflow.defaultMode
  let defaultMode: 'off' | 'on' = base.workflow.defaultMode
  if (defMode !== undefined) {
    if (defMode === 'on' || defMode === 'off') defaultMode = defMode
    else warnings.push(`workflow.defaultMode=${describeInvalid(defMode)} 非法，已回退 off`)
  }
  let logLevel = base.logLevel
  if (r.logLevel !== undefined) {
    if (r.logLevel === 'debug' || r.logLevel === 'info' || r.logLevel === 'warn' || r.logLevel === 'error') logLevel = r.logLevel
    else warnings.push(`logLevel=${describeInvalid(r.logLevel)} 非法，已回退 info`)
  }
  let allow: string[] | null = null
  if (scripts.allow !== undefined && scripts.allow !== null) {
    if (Array.isArray(scripts.allow) && scripts.allow.every((x) => typeof x === 'string')) {
      allow = scripts.allow.length ? [...new Set(scripts.allow as string[])] : null
    } else warnings.push('scripts.allow 应为字符串数组或 null，已视为不限')
  }
  let cwdRoots: string[] | undefined
  if (scripts.cwdRoots !== undefined) {
    if (Array.isArray(scripts.cwdRoots) && scripts.cwdRoots.every((x) => typeof x === 'string' && x.trim() !== '')) {
      if (scripts.cwdRoots.length) cwdRoots = [...new Set(scripts.cwdRoots as string[])]
    } else warnings.push('scripts.cwdRoots 应为非空字符串数组，已忽略（不限制根目录）')
  }
  const settings: Settings = {
    skillsEnabled: bool(skills, 'enabled', base.skillsEnabled, warnings),
    skillsRank: num(skills, 'rank', base.skillsRank, 0, 10_000, warnings),
    rolesEnabled: bool(roles, 'enabled', base.rolesEnabled, warnings),
    delegate: {
      enabled: bool(delegate, 'enabled', base.delegate.enabled, warnings),
      maxActivePerParent: num(delegate, 'maxActivePerParent', base.delegate.maxActivePerParent, 1, 16, warnings),
      maxDepth: num(delegate, 'maxDepth', base.delegate.maxDepth, 0, 4, warnings),
      defaultAgentPreset,
    },
    workflow: {
      enabled: bool(workflow, 'enabled', base.workflow.enabled, warnings),
      defaultMode,
      restrictNativeTools: bool(workflow, 'restrictNativeTools', base.workflow.restrictNativeTools, warnings),
      maxRemindersPerSession: num(workflow, 'maxRemindersPerSession', base.workflow.maxRemindersPerSession, 0, 50, warnings),
      firstTurns: num(workflow, 'firstTurns', base.workflow.firstTurns, 1, 100, warnings),
      firstUsagePercent: num(workflow, 'firstUsagePercent', base.workflow.firstUsagePercent, 1, 95, warnings),
      intervalTurns: num(workflow, 'intervalTurns', base.workflow.intervalTurns, 1, 100, warnings),
    },
    scripts: {
      enabled: bool(scripts, 'enabled', base.scripts.enabled, warnings),
      timeoutMs: num(scripts, 'timeoutMs', base.scripts.timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS, 1000, SCRIPT_MAX_TIMEOUT_MS, warnings),
      allow,
      ...(cwdRoots ? { cwdRoots } : {}),
    },
    uiEnabled: bool(ui, 'enabled', base.uiEnabled, warnings),
    logLevel,
    degradeOnCatalogFailure: bool(r, 'degradeOnCatalogFailure', base.degradeOnCatalogFailure, warnings),
  }
  return { settings, warnings }
}
