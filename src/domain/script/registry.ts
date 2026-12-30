/**
 * 白名单脚本注册表（15 §2）：参数 schema、输入校验、argv 组装（execFile 直传，无 shell）。
 * 路径只允许工作区内相对路径或 scratch 内安全文件名；不暴露任意命令/任意 flags。
 */
import { isAbsolutePath, resolvePathPure } from '../../shared/path-pure.js'
import { fail, ok, type Result } from '../../shared/errors.js'
import { SCRIPT_IDS, type ScriptId } from '../../shared/constants.js'

export { SCRIPT_DESCRIPTORS } from './descriptors.js'
export type { ScriptDescriptor, ScriptParamDef } from './descriptors.js'
import { SCRIPT_DESCRIPTORS } from './descriptors.js'
import type { ScriptDescriptor, ScriptParamDef } from './descriptors.js'

export function isScriptId(id: string): id is ScriptId {
  return (SCRIPT_IDS as readonly string[]).includes(id)
}

function bad(msg: string): Result<never> {
  return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, msg)
}

/** 工作区相对路径：拒绝绝对路径、盘符、UNC、NUL 与越界 `..`。 */
export function resolveInside(baseDir: string, rel: string, label: string): Result<string> {
  if (typeof rel !== 'string' || !rel.trim() || rel.length > 512 || rel.includes('\0') || rel.includes('\n') || rel.includes('\r')) {
    return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, `${label} 必须是合法相对路径`)
  }
  if (isAbsolutePath(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('\\\\') || rel.startsWith('/')) {
    return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, `${label} 不允许绝对路径`)
  }
  const normalized = rel.replaceAll('\\', '/')
  if (normalized.split('/').some((seg) => seg === '..')) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, `${label} 不允许包含 ".."`)
  const abs = resolvePathPure(baseDir, rel)
  const base = resolvePathPure(baseDir)
  const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/'
  if (abs !== base && !abs.startsWith(base + sep)) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, `${label} 越界`)
  return ok(abs)
}

export function resolveInScratch(scratchDir: string, name: string): Result<string> {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(name) || name.startsWith('.')) {
    return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, 'file 必须是 1–40 位字母数字/._-，且不以点开头')
  }
  const abs = resolvePathPure(scratchDir, name)
  const base = resolvePathPure(scratchDir)
  const sep = base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/'
  if (!abs.startsWith(base + sep)) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'file 越界')
  return ok(abs)
}

export interface BuiltInvocation {
  /** 直接传给 child_process.execFile，不经过 shell */
  cmd: string
  argv: string[]
  /** 相对 pluginRoot 的 cwd（脚本 cwd 由 service 设为会话工作区，这里不放宽） */
  envExtra?: Record<string, string>
}

function strParam(input: Record<string, unknown>, name: string, required = false): Result<string | undefined> {
  const v = input[name]
  if (v === undefined || v === null) return required ? bad(`缺少必填参数 ${name}`) : ok(undefined)
  if (typeof v !== 'string' || v.length > 4096 || v.includes('\0')) return bad(`${name} 必须是不超过 4096 字符的字符串`)
  if (required && v.trim() === '') return bad(`${name} 不能为空`)
  return ok(v)
}

function intParam(input: Record<string, unknown>, name: string, min: number, max: number): Result<number | undefined> {
  const v = input[name]
  if (v === undefined || v === null) return ok(undefined)
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN
  if (!Number.isInteger(n) || n < min || n > max) return bad(`${name} 必须是 ${min}–${max} 的整数`)
  return ok(n)
}

function boolParam(input: Record<string, unknown>, name: string): Result<boolean | undefined> {
  const v = input[name]
  if (v === undefined || v === null) return ok(undefined)
  if (typeof v !== 'boolean') return bad(`${name} 必须是布尔值`)
  return ok(v)
}

export interface ScriptBuildContext {
  nodeBin: string
  pluginRoot: string
  cwd: string
  scratchDir: string
  /** sh 可执行文件（Windows 下由 service 探测，缺失时直接 RUNTIME_MISSING） */
  shBin?: string
  jobId: string
}

/**
 * 校验用户输入并组装 execFile 参数（白名单字段 → 固定 flags → 固定脚本入口）。
 * 所有参数值仅以独立 argv 传递，不存在字符串拼接。
 */
export function buildScriptInvocation(id: ScriptId, rawInput: unknown, ctx: ScriptBuildContext): Result<BuiltInvocation> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return bad('args 必须是对象')
  const input = rawInput as Record<string, unknown>
  const allowed = new Set(SCRIPT_DESCRIPTORS[id].params.map((p) => p.name))
  for (const k of Object.keys(input)) if (!allowed.has(k)) return bad(`未知参数 "${k}"；允许：${[...allowed].join(', ')}`)

  switch (id) {
    case 'watch-pr': {
      const pr = intParam(input, 'pr', 1, 99_999_999)
      if (!pr.ok) return pr
      const statusOnly = boolParam(input, 'status_only')
      if (!statusOnly.ok) return statusOnly
      const polling = statusOnly.value === false
      const interval = intParam(input, 'interval_sec', 5, 3600)
      if (!interval.ok) return interval
      if (interval.value !== undefined && !polling) return bad('interval_sec 仅在 status_only=false 时生效')
      const pretty = boolParam(input, 'pretty')
      if (!pretty.ok) return pretty
      const allowDraft = boolParam(input, 'allow_draft')
      if (!allowDraft.ok) return allowDraft
      const owner = strParam(input, 'owner')
      if (!owner.ok) return owner
      const repo = strParam(input, 'repo')
      if (!repo.ok) return repo
      for (const [n, v] of [
        ['owner', owner.value],
        ['repo', repo.value],
      ] as const) {
        if (v !== undefined && !/^[A-Za-z0-9_.-]{1,60}$/.test(v)) return bad(`${n} 含非法字符`)
      }
      const argv = [
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=TypeStripping',
        resolvePathPure(ctx.pluginRoot, SCRIPT_DESCRIPTORS[id].entry),
      ]
      if (owner.value) argv.push('--owner', owner.value)
      if (repo.value) argv.push('--repo', repo.value)
      if (pr.value) argv.push('--pr', String(pr.value))
      if (interval.value) argv.push('--interval', String(interval.value))
      if (allowDraft.value) argv.push('--allow-draft')
      if (pretty.value) argv.push('--pretty')
      if (!polling) argv.push('--status-only')
      return ok({ cmd: ctx.nodeBin, argv })
    }
    case 'worktree-audit': {
      const json = boolParam(input, 'json')
      if (!json.ok) return json
      let rel = ''
      const path = strParam(input, 'path')
      if (!path.ok) return path
      if (path.value) {
        const r = resolveInside(ctx.cwd, path.value, 'path')
        if (!r.ok) return r
        rel = path.value
      }
      if (!ctx.shBin) return fail('PSTACK_SCRIPT_RUNTIME_MISSING', undefined, '当前系统没有可用的 sh（Windows 请安装 Git Bash/WSL）')
      const argv = [resolvePathPure(ctx.pluginRoot, SCRIPT_DESCRIPTORS[id].entry)]
      if (rel) argv.push(rel)
      if (json.value) argv.push('--json')
      return ok({ cmd: ctx.shBin, argv })
    }
    case 'decision-log': {
      const fileRaw = strParam(input, 'file')
      if (!fileRaw.ok) return fileRaw
      const file = resolveInScratch(ctx.scratchDir, fileRaw.value ?? 'decisions.tsv')
      if (!file.ok) return file
      const fields: string[] = []
      for (const name of ['phase', 'decision', 'why', 'evidence', 'result']) {
        const v = strParam(input, name, true)
        if (!v.ok) return v
        fields.push(v.value!)
      }
      return ok({
        cmd: ctx.nodeBin,
        argv: [resolvePathPure(ctx.pluginRoot, 'dist/host/script-entries/decision-log.js'), file.value, ...fields],
        envExtra: { PSTACK_SCRATCH_DIR: ctx.scratchDir },
      })
    }
    case 'statechart-tla': {
      const spec = strParam(input, 'spec', true)
      if (!spec.ok) return spec
      if (!spec.value!.toLowerCase().endsWith('.tla')) return bad('spec 必须是 .tla 文件')
      const specAbs = resolveInside(ctx.cwd, spec.value!, 'spec')
      if (!specAbs.ok) return specAbs
      const outDir = resolvePathPure(ctx.scratchDir, `statechart-${ctx.jobId}`)
      const argv = [
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=TypeStripping',
        resolvePathPure(ctx.pluginRoot, SCRIPT_DESCRIPTORS[id].entry),
        specAbs.value,
        '--out',
        outDir,
      ]
      const config = strParam(input, 'config')
      if (!config.ok) return config
      if (config.value) {
        if (!config.value.toLowerCase().endsWith('.cfg')) return bad('config 必须是 .cfg 文件')
        const r = resolveInside(ctx.cwd, config.value, 'config')
        if (!r.ok) return r
        argv.push('--config', r.value)
      }
      const view = strParam(input, 'view')
      if (!view.ok) return view
      if (view.value) {
        if (!/\.(ts|mjs|js)$/i.test(view.value)) return bad('view 必须是 .ts/.mjs/.js 模块')
        const r = resolveInside(ctx.cwd, view.value, 'view')
        if (!r.ok) return r
        argv.push('--view', r.value)
      }
      return ok({ cmd: ctx.nodeBin, argv })
    }
    case 'statechart-lean': {
      const file = strParam(input, 'file', true)
      if (!file.ok) return file
      if (!file.value!.toLowerCase().endsWith('.lean')) return bad('file 必须是 .lean 文件')
      const fileAbs = resolveInside(ctx.cwd, file.value!, 'file')
      if (!fileAbs.ok) return fileAbs
      const theorem = strParam(input, 'theorem', true)
      if (!theorem.ok) return theorem
      if (!/^[A-Za-z_][A-Za-z0-9_.']{0,120}$/.test(theorem.value!)) return bad("theorem 必须是合法的 Lean 声明名（字母/数字/_.'）")
      const tactics = boolParam(input, 'tactics')
      if (!tactics.ok) return tactics
      const outDir = resolvePathPure(ctx.scratchDir, `statechart-${ctx.jobId}`)
      const argv = [
        '--disable-warning=ExperimentalWarning',
        '--disable-warning=TypeStripping',
        resolvePathPure(ctx.pluginRoot, SCRIPT_DESCRIPTORS[id].entry),
        fileAbs.value,
        theorem.value!,
        '--out',
        outDir,
      ]
      const view = strParam(input, 'view')
      if (!view.ok) return view
      if (view.value) {
        if (!/\.(ts|mjs|js)$/i.test(view.value)) return bad('view 必须是 .ts/.mjs/.js 模块')
        const r = resolveInside(ctx.cwd, view.value, 'view')
        if (!r.ok) return r
        argv.push('--view', r.value)
      }
      if (tactics.value) argv.push('--tactics')
      return ok({ cmd: ctx.nodeBin, argv })
    }
  }
}

/** 从父进程环境构造最小环境变量集合（不继承完整 env）。 */
export function buildChildEnv(base: NodeJS.ProcessEnv, extra?: Record<string, string>): Record<string, string> {
  const allow = [
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'SYSTEMROOT',
    'SystemRoot',
    'COMSPEC',
    'ComSpec',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TERM',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'LEAN_SYSROOT',
    'MISE_DATA_DIR',
    'MISE_CACHE_DIR',
    'MISE_CONFIG_DIR',
  ]
  const out: Record<string, string> = {}
  for (const k of allow) {
    const v = base[k] ?? (allow.includes('PATH') ? base.Path : undefined)
    if (typeof v === 'string' && v.length) out[k.toUpperCase()] = v
  }
  if (out.PATH) {
    const pathValue = out.PATH
    out.Path = pathValue
    out.PATH = pathValue
  }
  if (extra) for (const [k, v] of Object.entries(extra)) out[k] = v
  return out
}

export function descriptorSummary(d: ScriptDescriptor): {
  id: ScriptId
  title: string
  description: string
  risk: string
  runtime: string
  params: readonly ScriptParamDef[]
  hints: readonly string[]
} {
  return { id: d.id, title: d.title, description: d.description, risk: d.risk, runtime: d.runtime, params: d.params, hints: d.hints }
}
