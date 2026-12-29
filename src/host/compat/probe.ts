/**
 * 宿主能力/版本/外部工具探测（ToolProbePort 实现）。
 * 全部失败安全：任何探测异常都降级为 false/unknown，不抛出阻塞插件加载。
 */
import { accessSync, constants, existsSync, openSync, readSync, closeSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { PLUGIN_VERSION } from '../../shared/constants.js'
import { redactText } from '../../shared/util.js'
import type { ToolProbePort, ToolProbeResult } from '../../app/doctor-service.js'
import { getService } from '../exec-utils.js'

type ProbeToolName = Parameters<ToolProbePort['which']>[0]

const PROBE_TOOLS: readonly ProbeToolName[] = ['gh', 'git', 'node', 'sh', 'bun', 'rg', 'mise', 'java', 'lean']

function parseHostPackage(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown }
    if (typeof parsed.version !== 'string' || !parsed.version) return null
    if (typeof parsed.name === 'string' && !parsed.name.startsWith('@deepseek-ai/dsh')) return null
    return parsed.version
  } catch {
    return null
  }
}

/** 从给定可执行/脚本路径向上查找 `resources/app.asar`（桌面安装与内嵌 node 运行时均可命中）。 */
function readAsarVersion(asar: string): string | null {
  if (!existsSync(asar)) return null
  try {
    const fd = openSync(asar, 'r')
    try {
      const head = Buffer.alloc(16)
      readSync(fd, head, 0, 16, 0)
      const headerPickleSize = head.readUInt32LE(4)
      const base = 8 + headerPickleSize
      const jsonLen = head.readUInt32LE(12)
      if (jsonLen <= 0 || jsonLen > 64 * 1024 * 1024) return null
      const buf = Buffer.alloc(jsonLen)
      readSync(fd, buf, 0, jsonLen, 16)
      const index = JSON.parse(buf.toString('utf8')) as { files?: Record<string, { files?: unknown; size?: number; offset?: string }> }
      const pkg = index.files?.['package.json']
      if (!pkg || pkg.files || !pkg.offset || !pkg.size || pkg.size > 1024 * 1024) return null
      const content = Buffer.alloc(pkg.size)
      readSync(fd, content, 0, pkg.size, base + Number(pkg.offset))
      const v = parseHostPackage(content.toString('utf8'))
      if (v) return v
    } finally {
      closeSync(fd)
    }
  } catch {
    /* 非 Electron 可直接 raw 解析；Electron 虚拟 fs 下回退到虚拟路径读取 */
  }
  // Electron 宿主进程的 fs 已打 asar 补丁：`app.asar/package.json` 作为虚拟路径读取，
  // 避免把 app.asar 当普通文件做 raw open/read 时失败（表现为宿主版本 unknown）。
  try {
    return parseHostPackage(readFileSync(join(asar, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 读 app.asar 根 package.json 的 version（桌面宿主与内嵌 node 运行时）。 */
export function detectAsarVersion(exePath: string): string | null {
  if (!exePath) return null
  const seen = new Set<string>()
  let dir = dirname(resolve(exePath))
  for (let i = 0; i < 9; i++) {
    for (const candidate of [join(dir, 'resources', 'app.asar'), join(dir, 'Resources', 'app.asar'), join(dir, 'app.asar')]) {
      if (seen.has(candidate)) continue
      seen.add(candidate)
      const v = readAsarVersion(candidate)
      if (v) return v
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function detectHostVersion(ctx: unknown): string {
  const c = ctx as Record<string, unknown> | undefined
  for (const k of ['hostVersion', 'dshVersion']) {
    // Cordis Context 对未 inject 的服务属性访问会抛错，必须容错读取。
    try {
      const v = c?.[k]
      if (typeof v === 'string' && v) return v
    } catch {
      /* ignore Cordis inject guard */
    }
  }
  for (const k of ['DSH_HOST_VERSION', 'DSH_VERSION']) {
    const v = process.env[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  // 桌面/内嵌运行时：从可执行文件与入口脚本路径向上找 resources/app.asar
  const asarV = detectAsarVersion(process.execPath) ?? (process.argv[1] ? detectAsarVersion(process.argv[1]) : null)
  if (asarV) return asarV
  // CLI：argv[1] 落在 @deepseek-ai/dsh 包内
  try {
    let dir = dirname(resolve(process.argv[1] ?? ''))
    for (let i = 0; i < 4; i++) {
      const p = join(dir, 'package.json')
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, 'utf8')) as { name?: string; version?: string }
        if (pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string') return pkg.version
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    /* ignore */
  }
  return 'unknown'
}

function findInPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : ['']
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, process.platform === 'win32' && !/\.(exe|cmd|bat|com)$/i.test(name) ? `${name}${ext}` : name)
      try {
        if (!statSync(candidate).isFile()) continue
        accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
        return candidate
      } catch {
        /* next */
      }
    }
  }
  return undefined
}

function runCapture(cmd: string, argv: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(cmd, argv, { timeout: timeoutMs, windowsHide: true, maxBuffer: 128 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export class HostProbe implements ToolProbePort {
  readonly hostVersion: string
  readonly nodeVersion: string = process.version
  presetsRegistered: string[] = []
  skillsProviderRegistered = false
  webApiMounted = false
  configValid = true
  private readonly capCache = new Map<string, boolean>()
  private readonly whichCache = new Map<ProbeToolName, ToolProbeResult>()

  constructor(private readonly ctx: unknown) {
    this.hostVersion = detectHostVersion(ctx)
    this.refreshCapabilities()
  }

  /** 重新探测宿主服务能力（动态服务就绪/卸载后刷新）。 */
  refreshCapabilities(): Record<string, boolean> {
    const has = (name: string, method?: string): boolean => {
      const svc = getService<Record<string, unknown>>(this.ctx, name)
      if (!svc) return false
      return method ? typeof svc[method] === 'function' : true
    }
    const subagents = getService<Record<string, unknown>>(this.ctx, 'subagents')
    let forkProvider = false
    let spawnProvider = false
    if (subagents && typeof subagents.getProvider === 'function') {
      try {
        forkProvider = !!subagents.getProvider('fork')
      } catch {
        forkProvider = false
      }
      try {
        spawnProvider = !!subagents.getProvider('spawn')
      } catch {
        spawnProvider = false
      }
    }
    const caps: Record<string, boolean> = {
      tools: has('tools', 'register'),
      toolsRestrict: has('tools', 'restrict'),
      commands: has('commands', 'register'),
      skills: has('skills', 'registerProvider'),
      systemPrompt: has('systemPrompt', 'context'),
      llm: has('llm', 'listProviders'),
      subagents: has('subagents', 'startActivation'),
      forkProvider,
      spawnProvider,
      subagentProvider: spawnProvider || forkProvider,
      agentPresets: has('agentPresets', 'register'),
      storageDomain: has('storageDomain', 'open'),
      typertGateway: has('typertGateway', 'invokeRpc'),
      webServer: has('webServer', 'register'),
    }
    for (const [k, v] of Object.entries(caps)) this.capCache.set(k, v)
    return caps
  }

  get capabilities(): Record<string, boolean> {
    return Object.fromEntries(this.capCache)
  }

  setCapability(name: string, value: boolean): void {
    this.capCache.set(name, value)
  }
  /** 同步查找可执行文件（供 ScriptService preflight；结果同样缓存）。 */
  whichSync(name: ProbeToolName): string | undefined {
    const cached = this.whichCache.get(name)
    if (cached) return cached.found ? cached.path : undefined
    const p = findInPath(name)
    this.whichCache.set(name, p ? { found: true, path: p } : { found: false })
    return p
  }
  invalidateWhich(): void {
    this.whichCache.clear()
  }

  async which(name: ProbeToolName): Promise<ToolProbeResult> {
    if (!PROBE_TOOLS.includes(name)) return { found: false }
    const cached = this.whichCache.get(name)
    if (cached) return cached
    const p = findInPath(name)
    const result: ToolProbeResult = p ? { found: true, path: p } : { found: false }
    if (name === 'node' && p) result.version = process.version
    this.whichCache.set(name, result)
    return result
  }

  /** 仅调用 `gh auth status` 判断登录态；不读取/不记录 token 内容。 */
  async ghAuth(): Promise<{ authed: boolean; detail?: string }> {
    const gh = await this.which('gh')
    if (!gh.found) return { authed: false, detail: '未找到 gh' }
    try {
      const { code, stdout, stderr } = await runCapture(gh.path!, ['auth', 'status'], 4000)
      const detail = redactText(
        (stdout || stderr || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)[0] ?? '',
      )
      return code === 0
        ? { authed: true, ...(detail ? { detail: detail.slice(0, 160) } : {}) }
        : { authed: false, detail: detail.slice(0, 160) || '未登录' }
    } catch (e) {
      return { authed: false, detail: redactText(e instanceof Error ? e.message : String(e)).slice(0, 160) }
    }
  }

  summary(): Record<string, unknown> {
    return {
      pluginVersion: PLUGIN_VERSION,
      hostVersion: this.hostVersion,
      nodeVersion: this.nodeVersion,
      capabilities: this.capabilities,
      presetsRegistered: this.presetsRegistered,
      skillsProviderRegistered: this.skillsProviderRegistered,
      webApiMounted: this.webApiMounted,
      configValid: this.configValid,
    }
  }
}
