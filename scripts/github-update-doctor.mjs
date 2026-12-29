#!/usr/bin/env node
/**
 * DSH GitHub 更新预检诊断（只读，不修改 profile 或全局 git 配置）。
 * 复现 @deepseek-ai/dsh-plugin-manager 的预检：git -c credential.helper= ls-remote -- <repo> HEAD。
 * 用法：node scripts/github-update-doctor.mjs [--profile desktop] [--dsh-home <dir>] [--spec <url>]
 *       [--timeout-ms <ms>] [--offline] [--json]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_TIMEOUT_MS = 5000
export const DEFAULT_REPO_URL = 'https://github.com/xuanyuanchumo/dsh-pstack-plus'
export const DEFAULT_SSH_URL = 'ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git'

function shellEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
    LC_ALL: 'C',
  }
}

/** 从 cordis.patch.yml / cordis.yml 中解析 plugin-manager 的 githubConnectionTimeoutMs。 */
export function parseGithubTimeoutMs(text) {
  if (!text) return null
  const lines = String(text).split(/\r?\n/)
  let inEntry = false
  let inConfig = false
  let configIndent = 0
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = /^\s*/.exec(raw)?.[0].length ?? 0
    const trimmed = raw.trim()
    const item = /^-\s+(.*)$/.exec(trimmed)
    if (item) {
      inConfig = false
      inEntry = /^id:\s*["']?plugin-manager["']?$/.test(item[1].trim())
      continue
    }
    if (!inEntry) continue
    if (/^config:\s*$/.test(trimmed)) {
      inConfig = true
      configIndent = indent
      continue
    }
    if (inConfig && indent <= configIndent && !trimmed.startsWith('-')) inConfig = false
    if (!inConfig) continue
    const m = /^githubConnectionTimeoutMs:\s*["']?(\d+)["']?\s*(?:#.*)?$/.exec(trimmed)
    if (m) return Number(m[1])
  }
  return null
}

/** 找出 allowBuilds 中不是布尔值的条目（pnpm 会拒绝非布尔授权值）。 */
export function findInvalidAllowBuilds(text) {
  if (!text) return []
  const out = []
  let inBlock = false
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    const indent = /^\s*/.exec(raw)?.[0].length ?? 0
    const trimmed = raw.trim()
    if (indent === 0) {
      inBlock = /^allowBuilds:\s*$/.test(trimmed)
      continue
    }
    if (!inBlock) continue
    const sep = trimmed.indexOf(': ')
    if (sep < 0) continue
    const key = trimmed
      .slice(0, sep)
      .trim()
      .replace(/^["']|["']$/g, '')
    const value = trimmed
      .slice(sep + 2)
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '')
    if (value !== 'true' && value !== 'false') out.push({ line: i + 1, key, value })
  }
  return out
}

/** 解析 `git config --get-regexp '^url\..*\.insteadof$'` 输出。 */
export function parseUrlRewrites(output) {
  const out = []
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = /^url\.(.+)\.insteadof\s+(.+)$/i.exec(line.trim())
    if (m) out.push({ base: m[1], value: m[2].trim() })
  }
  return out
}

/** 判断当前 git 配置是否已把仓库 HTTPS URL（含 .git 变体）重写到其他传输。 */
export function hasRepoRewrite(rewrites, repoUrl) {
  const plain = repoUrl.replace(/\.git$/, '')
  return rewrites.some((r) => r.value === plain || r.value === `${plain}.git`)
}

function gitOutput(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: shellEnv(), windowsHide: true })
  return r.status === 0 ? (r.stdout || '').trim() : ''
}

/** 执行与宿主 plugin-manager 一致的只读预检命令。 */
export function probePreflight(spec, cwd, timeoutMs) {
  const started = Date.now()
  const r = spawnSync('git', ['-c', 'credential.helper=', 'ls-remote', '--', spec, 'HEAD'], {
    cwd,
    encoding: 'utf8',
    env: shellEnv(),
    timeout: timeoutMs,
    windowsHide: true,
  })
  const elapsedMs = Date.now() - started
  if (r.error?.code === 'ETIMEDOUT') {
    return { ok: false, timedOut: true, elapsedMs, status: null, detail: `timed out after ${timeoutMs}ms` }
  }
  if (r.error) return { ok: false, timedOut: false, elapsedMs, status: null, detail: r.error.message }
  const text = `${r.stderr || ''}\n${r.stdout || ''}`.trim()
  const detail = text.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ').slice(0, 300)
  return { ok: r.status === 0, timedOut: false, elapsedMs, status: r.status, detail }
}

function readIfExists(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}

function parseArgs(argv) {
  const out = {
    profile: 'desktop',
    dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
    spec: DEFAULT_REPO_URL,
    timeoutMs: null,
    offline: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--offline') out.offline = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (['--profile', '--dsh-home', '--spec', '--timeout-ms'].includes(a)) {
      const v = argv[++i]
      if (!v) throw new Error(`${a} 需要参数`)
      if (a === '--profile') out.profile = v
      else if (a === '--dsh-home') out.dshHome = v
      else if (a === '--spec') out.spec = v
      else out.timeoutMs = Math.max(1000, Number(v) || DEFAULT_TIMEOUT_MS)
    } else throw new Error(`未知参数：${a}`)
  }
  return out
}

export function buildDoctorReport(args) {
  const profileDir = join(args.dshHome, 'profiles', args.profile)
  const profileExists = existsSync(profileDir)
  const patch = readIfExists(join(profileDir, 'cordis.patch.yml'))
  const base = readIfExists(join(profileDir, 'cordis.yml'))
  const patchMs = parseGithubTimeoutMs(patch)
  const baseMs = parseGithubTimeoutMs(base)
  const configuredMs = patchMs ?? baseMs
  const effectiveMs = args.timeoutMs ?? configuredMs ?? DEFAULT_TIMEOUT_MS
  const source = args.timeoutMs !== null ? 'cli' : patchMs !== null ? 'cordis.patch.yml' : baseMs !== null ? 'cordis.yml' : 'default'

  let profilePkg = null
  try {
    profilePkg = JSON.parse(readIfExists(join(profileDir, 'package.json')) || 'null')
  } catch {
    profilePkg = null
  }
  const dependencySpec = profilePkg?.dependencies?.['dsh-pstack-plus'] ?? null
  let installedVersion = null
  try {
    const pkg = JSON.parse(readIfExists(join(profileDir, 'node_modules', 'dsh-pstack-plus', 'package.json')) || 'null')
    installedVersion = pkg?.version ?? null
  } catch {
    installedVersion = null
  }

  const allowBuildsText = readIfExists(join(profileDir, 'pnpm-workspace.yaml'))
  const invalidAllowBuilds = findInvalidAllowBuilds(allowBuildsText)
  const rewrites = profileExists
    ? parseUrlRewrites(gitOutput(['config', '--global', '--get-regexp', '^url\\..*\\.insteadof$'], profileDir))
    : []
  const matchedRewrite = hasRepoRewrite(rewrites, args.spec)

  let hostSpec = null
  let directSsh = null
  if (profileExists && !args.offline) {
    hostSpec = probePreflight(args.spec, profileDir, effectiveMs)
    if (!hostSpec.ok) directSsh = probePreflight(DEFAULT_SSH_URL, profileDir, effectiveMs)
  }

  const installedPresent = Boolean(dependencySpec) || Boolean(installedVersion)
  const ok = profileExists && installedPresent && invalidAllowBuilds.length === 0 && (args.offline || Boolean(hostSpec?.ok))
  return {
    ok,
    profileDir,
    profileExists,
    spec: args.spec,
    timeout: { configuredMs, effectiveMs, source },
    installed: { present: installedPresent, dependencySpec, version: installedVersion },
    rewrites: { matched: matchedRewrite, count: rewrites.length },
    allowBuilds: { invalid: invalidAllowBuilds },
    probes: { hostSpec, directSsh },
    offline: args.offline,
  }
}

function printHuman(report) {
  const lines = []
  lines.push(`[github-update-doctor] profile=${report.profileDir}`)
  if (!report.profileExists) lines.push('  FAIL profile 目录不存在')
  const t = report.timeout
  lines.push(
    `  预检超时: 生效 ${t.effectiveMs}ms（来源 ${t.source}${t.configuredMs === null ? '；未显式配置则宿主默认 5000ms' : `；配置值 ${t.configuredMs}ms`}）`,
  )
  lines.push(
    report.installed.present
      ? `  已安装: version=${report.installed.version ?? '未知'} spec=${report.installed.dependencySpec ?? '未知'}`
      : '  已安装: 未安装（profile 缺少 dsh-pstack-plus 依赖，需要重新安装）',
  )
  lines.push(`  git insteadOf 重写: ${report.rewrites.matched ? '已匹配本仓库' : '未匹配'}（全局规则 ${report.rewrites.count} 条）`)
  if (report.allowBuilds.invalid.length > 0) {
    for (const item of report.allowBuilds.invalid) {
      lines.push(`  FAIL pnpm-workspace.yaml:${item.line} allowBuilds 值不是布尔值: ${item.value}（${item.key}）`)
    }
  } else {
    lines.push('  allowBuilds: 无非法占位符')
  }
  if (report.offline) {
    lines.push('  网络预检: 已跳过（--offline）')
  } else if (report.probes.hostSpec) {
    const h = report.probes.hostSpec
    lines.push(`  宿主等价预检: ${h.ok ? 'PASS' : h.timedOut ? 'TIMEOUT' : 'FAIL'} ${h.elapsedMs}ms${h.detail ? ` — ${h.detail}` : ''}`)
    const s = report.probes.directSsh
    if (s)
      lines.push(
        `  SSH 443 直连探测: ${s.ok ? 'PASS' : s.timedOut ? 'TIMEOUT' : 'FAIL'} ${s.elapsedMs}ms${s.detail ? ` — ${s.detail}` : ''}`,
      )
  }
  if (!report.ok) {
    lines.push('  修复建议:')
    lines.push(`    1) 预构建包更新: dsh plugin --profile desktop add ${DEFAULT_REPO_URL}/releases/latest/download/dsh-pstack-plus.tgz`)
    lines.push('    2) cordis.patch.yml 的 plugin-manager.config.githubConnectionTimeoutMs 建议设为 20000–30000')
    lines.push(`    3) 若 SSH 443 可用，将仓库 HTTPS 重写到 ${DEFAULT_SSH_URL}`)
  }
  console.log(lines.join('\n'))
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[github-update-doctor] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(
      '用法: node scripts/github-update-doctor.mjs [--profile desktop] [--dsh-home <dir>] [--spec <url>]\n' +
        '       [--timeout-ms <ms>] [--offline] [--json]',
    )
    return
  }
  const report = buildDoctorReport(args)
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else printHuman(report)
  process.exitCode = report.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
