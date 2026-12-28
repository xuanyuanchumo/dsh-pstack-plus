/**
 * DSH 桌面/CLI 宿主本地探测工具（零依赖，供 host-probe / host-smoke 复用）。
 * 仅做只读文件系统探测与 semver 比较，不启动宿主、不访问网络。
 */
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

const PRODUCT = 'DeepSeek Harness'

function parseHostPackage(raw) {
  try {
    const p = JSON.parse(raw)
    if (typeof p?.version !== 'string' || !p.version) return null
    if (typeof p?.name === 'string' && !p.name.startsWith('@deepseek-ai/dsh')) return null
    return p.version
  } catch { return null }
}

function readAsarRootPackage(asar) {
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
      const index = JSON.parse(buf.toString('utf8'))
      const pkg = index.files?.['package.json']
      if (!pkg || pkg.files || !pkg.offset || !pkg.size || pkg.size > 1024 * 1024) return null
      const content = Buffer.alloc(pkg.size)
      readSync(fd, content, 0, pkg.size, base + Number(pkg.offset))
      const v = parseHostPackage(content.toString('utf8'))
      if (v) return v
    } finally { closeSync(fd) }
  } catch { /* Electron 虚拟 fs 下回退到虚拟路径 */ }
  try { return parseHostPackage(readFileSync(join(asar, 'package.json'), 'utf8')) } catch { return null }
}

/** 从可执行文件/CLI 路径向上查找 `resources/app.asar` 并返回应用根目录与版本。 */
export function inspectInstallPath(inputPath) {
  if (!inputPath) return null
  let cur = resolve(inputPath)
  try { cur = realpathSync(cur) } catch { /* keep resolved */ }
  const start = statSync(cur).isDirectory() ? cur : dirname(cur)
  let dir = start
  for (let i = 0; i < 10; i++) {
    for (const rel of ['resources/app.asar', 'Resources/app.asar', 'app.asar']) {
      const asar = join(dir, rel)
      if (!existsSync(asar)) continue
      const appRoot = rel === 'app.asar' ? dir : dirname(dirname(asar))
      const version = readAsarRootPackage(asar)
      return { appRoot, asar, version }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function isFile(p) {
  try { return statSync(p).isFile() } catch { return false }
}

function isExecutable(p) {
  try {
    accessSync(p, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return statSync(p).isFile()
  } catch { return false }
}

function findOnPath() {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh.bat'] : ['dsh']
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const name of names) {
      const p = join(dir, name)
      if (isFile(p)) return p
    }
  }
  return null
}

function cliCandidatesForApp(appRoot) {
  const out = []
  for (const base of [appRoot, join(appRoot, 'Contents')]) {
    const resources = join(base, 'Resources')
    const res = existsSync(resources) ? resources : join(base, 'resources')
    for (const name of process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh']) {
      out.push(join(res, 'runtime', 'cli', 'bin', name))
      out.push(join(res, 'cli', 'bin', name))
    }
  }
  return out
}

function exeCandidatesForApp(appRoot) {
  return [
    join(appRoot, `${PRODUCT}.exe`),
    join(appRoot, 'Contents', 'MacOS', PRODUCT),
    join(appRoot, 'DeepSeek Harness.app', 'Contents', 'MacOS', PRODUCT),
    join(appRoot, 'dsh'),
  ]
}

function defaultAppRoots() {
  const home = homedir()
  const list = []
  if (process.env.DSH_DESKTOP_DIR) list.push(process.env.DSH_DESKTOP_DIR)
  if (process.platform === 'win32') {
    for (const base of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'D:\\DSH', 'D:\\']) {
      if (base) list.push(join(base, PRODUCT), join(base, 'Programs', PRODUCT))
    }
  } else if (process.platform === 'darwin') {
    list.push('/Applications/DeepSeek Harness.app', join(home, 'Applications', 'DeepSeek Harness.app'))
  } else {
    list.push('/opt/DeepSeek Harness', join(home, '.local', 'share', 'DeepSeek Harness'))
  }
  return list
}

/** 定位 dsh CLI 与宿主安装；显式参数/DSH_BIN > DSH_DESKTOP_DIR > PATH > 常见安装目录。 */
export function locateHost(opts = {}) {
  const tried = []
  const explicitCli = opts.bin ?? process.env.DSH_BIN
  const explicitExe = opts.exe ?? process.env.DSH_EXE
  let cli = null
  let exe = null
  let appRoot = null
  let version = null
  let source = null

  const applyCli = (p, src) => {
    tried.push(p)
    if (!p || !isFile(p)) return false
    cli = p
    source = source ?? src
    const install = inspectInstallPath(p)
    if (install) {
      appRoot = install.appRoot
      const cand = exeCandidatesForApp(appRoot).find(isFile)
      if (cand) exe = cand
      version = install.version
    }
    return true
  }
  const applyExe = (p, src) => {
    tried.push(p)
    if (!p || !isFile(p)) return false
    exe = p
    source = source ?? src
    const install = inspectInstallPath(p)
    if (install) {
      appRoot = install.appRoot
      version = install.version
      const cand = cliCandidatesForApp(appRoot).find(isFile)
      if (cand) cli = cand
    }
    return true
  }

  if (explicitExe) applyExe(resolve(explicitExe), 'exe')
  if (explicitCli) applyCli(resolve(explicitCli), 'cli')
  if (!cli || !exe) {
    const onPath = findOnPath()
    if (onPath) applyCli(onPath, 'PATH')
  }
  if (!cli || !exe) {
    for (const root of defaultAppRoots()) {
      if (!existsSync(root)) continue
      if (!exe) { const c = exeCandidatesForApp(root).find(isFile); if (c) applyExe(c, 'default-dir') }
      if (!cli) { const c = cliCandidatesForApp(root).find(isFile); if (c) applyCli(c, 'default-dir') }
      if (cli && exe) break
    }
  }
  // 只有一个端存在时尝试互推
  if (cli && !exe) {
    const install = inspectInstallPath(cli)
    if (install) {
      appRoot = install.appRoot
      exe = exeCandidatesForApp(appRoot).find(isFile) ?? null
      version = version ?? install.version
    }
  }
  if (exe && !cli) {
    const install = inspectInstallPath(exe)
    if (install) {
      appRoot = install.appRoot
      cli = cliCandidatesForApp(appRoot).find(isFile) ?? null
      version = version ?? install.version
    }
  }
  if (!appRoot && exe) {
    const install = inspectInstallPath(exe)
    if (install) { appRoot = install.appRoot; version = version ?? install.version }
  }
  const envVersion = process.env.DSH_HOST_VERSION || process.env.DSH_VERSION
  if (typeof envVersion === 'string' && envVersion.trim()) version = envVersion.trim()
  return {
    found: Boolean(cli || exe),
    cli, exe, appRoot, version: version ?? 'unknown', source, tried,
  }
}

/** 与 src/shared/semver.ts 同规则的版本比较（无宿主上界；不可解析返回 null）。 */
export function isAtLeastText(version, floor) {
  const parse = (input) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(input).trim())
    if (!m) return null
    const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre }
  }
  const cmpPre = (a, b) => {
    if (!a.length && !b.length) return 0
    if (!a.length) return 1
    if (!b.length) return -1
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i]; const y = b[i]
      if (x === undefined) return -1
      if (y === undefined) return 1
      if (typeof x === 'number' && typeof y === 'number') { if (x !== y) return x < y ? -1 : 1; continue }
      if (typeof x === 'number') return -1
      if (typeof y === 'number') return 1
      if (x !== y) return x < y ? -1 : 1
    }
    return 0
  }
  const a = parse(version)
  const b = parse(floor)
  if (!a || !b) return null
  let c = 0
  for (const key of ['major', 'minor', 'patch']) { if (a[key] !== b[key]) { c = a[key] < b[key] ? -1 : 1; break } }
  if (c === 0) c = cmpPre(a.pre, b.pre)
  return c >= 0
}

export function readPluginFloor(packageJsonPath) {
  try {
    const m = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
    if (typeof m?.hostFloor === 'string' && m.hostFloor) return m.hostFloor
    const range = typeof m?.engines?.dsh === 'string' ? m.engines.dsh : ''
    const first = />=\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(range)
    if (first) return first[1].replace(/^v/, '')
    return '0.3.0-rc.5'
  } catch { return '0.3.0-rc.5' }
}