/**
 * ScriptService 前置守卫：cwd/输入路径 realpath 边界校验与入口预检。
 * 与执行生命周期解耦，便于独立测试与复用。
 */
import { resolve } from 'node:path'
import type { ScriptId } from '../shared/constants.js'
import { fail, ok, type Result } from '../shared/errors.js'
import { SCRIPT_DESCRIPTORS, resolveInside } from '../domain/script/registry.js'
import { isInsideDir } from './paths.js'
import type { FilePort, Settings } from './ports.js'

async function exists(files: FilePort, p: string): Promise<boolean> {
  const st = await files.stat(p).catch(() => null)
  return !!st && st.isFile
}

export async function verifyScriptCwd(files: FilePort, settings: Settings, cwd: string | undefined): Promise<Result<string>> {
  if (typeof cwd !== 'string' || !cwd.trim()) return fail('PSTACK_ARG_INVALID', undefined, '缺少 cwd（由宿主会话工作区提供）')
  let real: string
  try {
    real = await files.realpath(cwd)
  } catch {
    return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'cwd 不存在或不可访问')
  }
  const st = await files.stat(real).catch(() => null)
  if (!st || !st.isDirectory) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'cwd 不是目录')
  const roots = settings.scripts.cwdRoots
  if (roots && roots.length) {
    let allowed = false
    for (const r of roots) {
      try {
        const rr = await files.realpath(r)
        if (isInsideDir(rr, real)) {
          allowed = true
          break
        }
      } catch {
        /* 忽略不存在的配置根 */
      }
    }
    if (!allowed) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'cwd 不在 scripts.cwdRoots 允许范围内')
  }
  return ok(real)
}

export async function verifyScriptInputPaths(
  files: FilePort,
  scriptId: ScriptId,
  rawArgs: Record<string, unknown>,
  realCwd: string,
): Promise<Result<void>> {
  const fileFields: string[] =
    scriptId === 'statechart-tla' ? ['spec', 'config', 'view'] : scriptId === 'statechart-lean' ? ['file', 'view'] : []
  for (const field of fileFields) {
    const v = rawArgs[field]
    if (v === undefined || v === null || v === '') continue
    if (typeof v !== 'string') return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, `${field} 必须是字符串路径`)
    const lex = resolveInside(realCwd, v, field)
    if (!lex.ok) return lex
    let real: string
    try {
      real = await files.realpath(lex.value)
    } catch {
      return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, `${field} 文件不存在`)
    }
    if (!isInsideDir(realCwd, real)) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, `${field} 通过符号链接越出工作区`)
    const st = await files.stat(real).catch(() => null)
    if (!st || !st.isFile) return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, `${field} 不是普通文件`)
  }
  if (scriptId === 'worktree-audit' && typeof rawArgs.path === 'string' && rawArgs.path) {
    const lex = resolveInside(realCwd, rawArgs.path, 'path')
    if (!lex.ok) return lex
    let real: string
    try {
      real = await files.realpath(lex.value)
    } catch {
      return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'path 不存在')
    }
    if (!isInsideDir(realCwd, real)) return fail('PSTACK_SCRIPT_CWD_DENIED', undefined, 'path 越界')
    const st = await files.stat(real).catch(() => null)
    if (!st || !st.isDirectory) return fail('PSTACK_SCRIPT_ARG_INVALID', undefined, 'path 不是目录')
  }
  return ok(undefined)
}

export async function preflightScript(opts: {
  files: FilePort
  scriptId: ScriptId
  pluginRoot: string
  hasBinary?: (name: string) => boolean
  shPath?: () => string | undefined
}): Promise<Result<void>> {
  const { files, scriptId, pluginRoot } = opts
  const entry = SCRIPT_DESCRIPTORS[scriptId].entry
  const checkPath = scriptId === 'decision-log' ? resolve(pluginRoot, 'dist', entry) : resolve(pluginRoot, entry)
  if (!(await exists(files, checkPath))) return fail('PSTACK_SKILL_INVALID', undefined, `脚本入口缺失：${entry}（请重新构建/安装插件）`)
  if (scriptId === 'watch-pr') {
    const commander = resolve(pluginRoot, 'skills/dist/skills/poteto-mode/scripts/node_modules/commander/package.json')
    if (!(await exists(files, commander)))
      return fail('PSTACK_SKILL_INVALID', undefined, '缺少 vendored commander 依赖，请重新运行技能构建')
    if (opts.hasBinary && !opts.hasBinary('gh')) return fail('PSTACK_SCRIPT_RUNTIME_MISSING', undefined, '未找到 GitHub CLI (gh)')
  }
  if (scriptId === 'worktree-audit' && (!opts.shPath || !opts.shPath())) {
    return fail('PSTACK_SCRIPT_RUNTIME_MISSING', undefined, '未找到 sh（Windows 可安装 Git Bash 并加入 PATH）')
  }
  return ok(undefined)
}
