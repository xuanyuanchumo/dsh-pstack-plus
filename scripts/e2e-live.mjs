#!/usr/bin/env node
/**
 * L6 真实模型端到端（门控）：隔离 DSH_HOME + headless profile + 本插件，
 * 通过真实模型发起一次工具任务，校验插件激活/工具注册与最终输出。
 * 默认安全 SKIP（不消耗模型额度）；需显式：PSTACK_E2E_LIVE=1 npm run host:e2e
 * 用法：node scripts/e2e-live.mjs [--live] [--json] [--keep] [--bin <dsh>] [--task "..."] [--timeout-ms 120000]
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateHost } from './host-cli.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CRED_KEYS = ['DEEPSEEK_API_KEY', 'DSH_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']
const DEFAULT_TASK =
  'You MUST call the pstack_status tool exactly once with {}. After you receive its result, reply with the single token PONG and nothing else.'
const redact = (s) =>
  String(s ?? '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-<redacted>')
    .replace(/(?:token|key)=([^\s&"']+)/gi, '$1=<redacted>')

export function shouldSkipLive(env = process.env, args = []) {
  if (env.PSTACK_E2E_LIVE === '1' || args.includes('--live')) return { skip: false }
  return {
    skip: true,
    reason: '未设置 PSTACK_E2E_LIVE=1；为避免意外消耗模型额度默认跳过',
    command: 'PSTACK_E2E_LIVE=1 npm run host:e2e',
    credentialEnv: CRED_KEYS.filter((k) => Boolean(env[k])),
  }
}

export function buildHeadlessTask(text = DEFAULT_TASK) {
  return text
}

/** 解析 headless --json 的 NDJSON 事件（容错：非 JSON 行忽略），并提取最终文本。 */
export function analyzeLiveRun(stdout, stderr, logText, exitCode = 0) {
  const events = []
  let text = ''
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const ev = JSON.parse(trimmed)
      events.push(ev)
    } catch {
      /* 非 JSON 行忽略 */
    }
  }
  const allOut = String(stdout ?? '')
  text = allOut
  const pongSeen = /\bPONG\b/.test(allOut)
  const toolMentioned = /pstack_status/.test(allOut)
  const pluginActivated = /"msg":"plugin\.activated"/.test(logText ?? '')
  const toolsRegistered = /"msg":"tools\.registered"[^\n]*"count":7/.test(logText ?? '')
  const bootstrapFailed = /"msg":"plugin\.bootstrap_failed"/.test(logText ?? '')
  const checks = [
    { name: 'exit_zero', ok: exitCode === 0, detail: `exit=${exitCode}` },
    { name: 'plugin_activated', ok: pluginActivated, detail: `logBytes=${String(logText ?? '').length}` },
    { name: 'tools_registered_7', ok: toolsRegistered, detail: 'tools.registered count=7' },
    { name: 'no_bootstrap_failure', ok: !bootstrapFailed, detail: '无 bootstrap_failed' },
    { name: 'model_reply_or_tool', ok: pongSeen || toolMentioned, detail: `pong=${pongSeen} tool=${toolMentioned}` },
  ]
  return {
    ok: checks.every((c) => c.ok),
    checks,
    metrics: { events: events.length, stdoutChars: allOut.length, stderrChars: String(stderr ?? '').length, toolMentioned, pongSeen },
    textPreview: redact(text.slice(0, 400)),
  }
}

function spawnCli(cli, args, env, timeoutMs) {
  return new Promise((resolvePromise) => {
    const isCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli)
    const child = isCmd
      ? spawn(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `"${`"${cli}" ${args.map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}`}"`],
          {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsVerbatimArguments: true,
            windowsHide: true,
          },
        )
      : spawn(cli, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32')
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        else child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${e.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? -1, stdout, stderr, timedOut })
    })
  })
}

function parseArgs(argv) {
  const out = { live: false, json: false, keep: false, bin: undefined, task: DEFAULT_TASK, timeoutMs: 120000 }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--live') out.live = true
    else if (a === '--json') out.json = true
    else if (a === '--keep') out.keep = true
    else if (a === '--bin' || a === '--task' || a === '--timeout-ms') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} 需要参数`)
      if (a === '--bin') out.bin = v
      else if (a === '--task') out.task = v
      else out.timeoutMs = Math.max(5000, Number(v) || 120000)
    } else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[e2e-live] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log('用法: PSTACK_E2E_LIVE=1 node scripts/e2e-live.mjs [--json] [--keep] [--bin <dsh>] [--task "..."] [--timeout-ms 120000]')
    return
  }
  const gate = shouldSkipLive(process.env, process.argv.slice(2))
  if (gate.skip) {
    const report = { ok: true, level: 'L6', skipped: true, ...gate }
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else console.log(`[e2e-live] SKIP: ${gate.reason}（运行 ${gate.command}）`)
    return
  }
  const started = Date.now()
  const checks = []
  const report = { ok: false, level: 'L6', skipped: false, checks, elapsedMs: 0 }
  let tmp = null
  let passed = false
  try {
    const located = locateHost({ bin: args.bin })
    if (!located.cli) throw new Error('未找到 dsh CLI（用 --bin 或 DSH_BIN 指定）')
    for (const f of ['dist/host/index.js', 'skills/dist/manifest.json']) {
      if (!existsSync(join(ROOT, f))) throw new Error(`缺少构建产物 ${f}（先运行 npm run build）`)
    }
    tmp = await mkdtemp(join(tmpdir(), 'psp-e2e-'))
    const env = { ...process.env, DSH_HOME: tmp, PSTACK_E2E_LIVE: '1' }
    delete env.PSTACK_PLUS_HOME
    report.host = { cli: located.cli, version: located.version, credentialEnv: CRED_KEYS.filter((k) => Boolean(env[k])) }
    let init = await spawnCli(located.cli, ['--profile', 'e2e', '--from-default-profile', 'headless', '--dump-config'], env, 60000)
    if (init.code !== 0) init = await spawnCli(located.cli, ['--profile', 'e2e', 'headless', '--dump-config'], env, 60000)
    if (init.code !== 0) throw new Error(`初始化 headless profile 失败: ${redact(init.stderr || init.stdout).slice(-400)}`)
    const pluginRef = `file:${ROOT.replace(/\\/g, '/')}`
    const added = await spawnCli(located.cli, ['plugin', '--profile', 'e2e', 'add', pluginRef], env, 120000)
    if (added.code !== 0) throw new Error(`安装插件失败: ${redact(added.stderr || added.stdout).slice(-400)}`)
    const run = await spawnCli(located.cli, ['--profile', 'e2e', '--json', buildHeadlessTask(args.task)], env, args.timeoutMs)
    const logPath = join(tmp, 'pstack-plus', 'logs', 'plugin.log')
    const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
    const analysis = analyzeLiveRun(run.stdout, run.stderr, logText, run.timedOut ? -2 : run.code)
    checks.push(...analysis.checks)
    report.metrics = { ...analysis.metrics, elapsedMs: Date.now() - started }
    report.preview = analysis.textPreview
    passed = analysis.ok
    report.ok = passed
    if (!passed) report.error = redact(run.stderr || run.stdout).slice(-400)
  } catch (e) {
    report.ok = false
    report.error = redact(e instanceof Error ? e.message : String(e))
  } finally {
    report.elapsedMs = Date.now() - started
    if (tmp) {
      const keep = args.keep || !passed
      report.tempDir = keep ? tmp : undefined
      if (!keep) {
        try {
          rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
        } catch {
          /* ignore */
        }
      }
    }
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else {
      for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`)
      if (report.error) console.log(`✗ e2e error: ${report.error}`)
      console.log(`[e2e-live] ${report.ok ? 'PASS' : 'FAIL'} (${report.elapsedMs}ms)${report.tempDir ? ` temp=${report.tempDir}` : ''}`)
    }
    process.exitCode = report.ok ? 0 : 1
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) void main()
