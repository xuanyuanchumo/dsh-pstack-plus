#!/usr/bin/env node
/**
 * 真实 DSH Web 宿主隔离冒烟（不污染用户 ~/.dsh/profile）：
 * 隔离 DSH_HOME → 创建 profile → 安装本插件（file:）→ 启动 `dsh web --port 0` →
 * 校验 Web API/诊断/技能/模型目录/角色/客户端模块包/插件日志 → 清理进程与临时目录。
 * 用法：node scripts/host-smoke.mjs [--keep] [--json] [--bin <dsh-cli>] [--timeout-ms 60000]
 * 退出码：0 全部断言通过；1 冒烟失败（保留临时目录便于诊断，输出已脱敏）。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateHost, isAtLeastText, readPluginFloor } from './host-cli.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_RE = /dsh web:\s*(http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/
const redact = (s) => String(s ?? '').replace(/token=[^\s&"']+/gi, 'token=<redacted>')

function parseArgs(argv) {
  const out = { keep: false, json: false, bin: undefined, timeoutMs: 60000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--keep') out.keep = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--bin' || a === '--timeout-ms') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} 需要参数`)
      if (a === '--bin') out.bin = v
      else out.timeoutMs = Math.max(5000, Number(v) || 60000)
    } else throw new Error(`未知参数：${a}`)
  }
  return out
}

function spawnCli(cli, args, opts = {}) {
  const env = opts.env ?? process.env
  const stdio = opts.stdio ?? ['ignore', 'pipe', 'pipe']
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli)) {
    const line = `"${cli}" ${args.map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}`
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      env, stdio, windowsVerbatimArguments: true, windowsHide: true,
    })
  }
  return spawn(cli, args, { env, stdio, detached: process.platform !== 'win32' })
}

function runCli(cli, args, env, timeoutMs = 45000) {
  return new Promise((resolvePromise) => {
    const child = spawnCli(cli, args, { env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, timeoutMs)
    child.stdout.on('data', (c) => { stdout += String(c) })
    child.stderr.on('data', (c) => { stderr += String(c) })
    child.on('error', (e) => { clearTimeout(timer); resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${e.message}` }) })
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ code: code ?? -1, stdout, stderr }) })
  })
}

function killTree(child) {
  if (!child || !child.pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* ignore */ } }, 1500).unref()
    }
  } catch { /* ignore */ }
}

async function getJson(base, path, headers = {}) {
  const res = await fetch(base + path, { headers, signal: AbortSignal.timeout(15000) })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, json, text }
}

async function waitForApi(base, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastErr = 'not ready'
  let lastData = null
  while (Date.now() < deadline) {
    try {
      const r = await getJson(base, '/api/pstack-plus/summary')
      if (r.status === 200 && r.json?.ok) {
        lastData = r.json.data
        const ready = lastData?.skills?.total === 60 && lastData?.skills?.compiledHash
          && Array.isArray(lastData?.presets?.registered) && lastData.presets.registered.includes('pstack-readonly')
          && (lastData?.host?.presetsRegistered ?? []).includes('poteto-mode')
        if (ready) return lastData
        lastErr = '插件初始化未完成（skills/presets 尚未就绪）'
      } else lastErr = `HTTP ${r.status}`
    } catch (e) { lastErr = e.message }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`API 未就绪（${lastErr}: ${JSON.stringify(lastData?.host ?? null)}）`)
}

function check(name, cond, detail, checks) {
  const ok = Boolean(cond)
  checks.push({ name, ok, ...(detail ? { detail: redact(detail) } : {}) })
  return ok
}

function httpGetRaw(target, headers = {}) {
  const url = new URL(target)
  return new Promise((resolvePromise, reject) => {
    const req = http.get(url, { headers, timeout: 15000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolvePromise({
        status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(new Error('request timeout')) })
  })
}

async function assertHostIntegrity(originUrl, base, dshHome, expectedHostVersion, checks) {
  const rootUrl = new URL(originUrl)
  // 宿主 Web 登录是一条 303 + Set-Cookie（dsh-auth-*）：用不自动跟随重定向的原生 http 捕获会话 cookie。
  const login = await httpGetRaw(rootUrl.href)
  const setCookie = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : (login.headers['set-cookie'] ?? '')
  const cookie = setCookie.split(';')[0]
  const landing = login.status === 200 ? login : await httpGetRaw(new URL('/', rootUrl).href, cookie ? { cookie } : {})
  const html = landing.text
  check('client.page', landing.status === 200 && html.includes('dsh-pstack-plus/client.js'), `login=${login.status} status=${landing.status} cookie=${Boolean(cookie)}`, checks)
  const m = /(?:href|src)="(plugins\/\?\?[^"]*dsh-pstack-plus\/client\.js[^"]*)"/.exec(html)
  if (!m) { check('client.bundle', false, '根页面未引用插件客户端模块', checks); return }
  const bundleUrl = new URL(m[1].replace(/&amp;/g, '&'), rootUrl)
  const bundle = await fetch(bundleUrl, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(30000) })
  const js = await bundle.text()
  check('client.bundle', bundle.status === 200 && js.includes('__ModuleLoader__.load') && js.includes("id: 'dsh-pstack-plus'") && js.includes('createClient'),
    `status=${bundle.status} bytes=${js.length}`, checks)
  check('client.slots', ['settings.section', 'conversation.input.left', 'pstack-mode', 'sidebar.panellist'].every((s) => js.includes(s)),
    `hasSlots=${['settings.section', 'conversation.input.left', 'pstack-mode', 'sidebar.panellist'].filter((s) => js.includes(s)).join(',')}`, checks)

  const cat = await getJson(base, '/api/pstack-plus/catalog')
  check('api.catalog', cat.status === 200 && cat.json?.ok === true && Array.isArray(cat.json.data?.routes), `status=${cat.status}`, checks)
  const wf = await getJson(base, `/api/pstack-plus/settings`)
  check('api.settings', wf.status === 200 && wf.json?.data?.apiBase === '/api/pstack-plus', `status=${wf.status}`, checks)
  const unauthorized = await getJson(base, '/api/pstack-plus/roles', { origin: 'http://evil.example' })
  check('api.origin_guard', unauthorized.status === 403, `status=${unauthorized.status}`, checks)

  const logPath = join(dshHome, 'pstack-plus', 'logs', 'plugin.log')
  const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  check('log.activated', /"msg":"plugin\.activated"/.test(logText) && logText.includes(`"host":"${expectedHostVersion}"`),
    `log=${existsSync(logPath)} chars=${logText.length}`, checks)
  check('log.tools', /"msg":"tools\.registered"[^\n]*"count":7/.test(logText), 'tools.registered count=7', checks)
  check('log.skills_provider', /"msg":"skills\.provider_registered"/.test(logText), 'skills.provider_registered', checks)
  check('log.web_mounted', /"msg":"web\.api_mounted"/.test(logText), 'web.api_mounted', checks)
  check('log.no_bootstrap_failure', !/"msg":"plugin\.bootstrap_failed"/.test(logText), '无 bootstrap_failed', checks)
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) {
    console.error(`[host-smoke] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log('用法: node scripts/host-smoke.mjs [--keep] [--json] [--bin <dsh-cli>] [--timeout-ms 60000]')
    return
  }
  const started = Date.now()
  const checks = []
  let tmp = null
  let child = null
  let passed = false
  const report = { ok: false, host: {}, checks, elapsedMs: 0 }

  try {
    for (const f of ['dist/host/index.js', 'dist/client.js', 'skills/dist/manifest.json']) {
      if (!existsSync(join(ROOT, f))) throw new Error(`缺少构建产物 ${f}（先运行 npm run build）`)
    }
    const floor = readPluginFloor(join(ROOT, 'package.json'))
    const pluginVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
    const located = locateHost({ bin: args.bin })
    if (!located.cli) throw new Error('未找到 dsh CLI（可用 --bin 或 DSH_BIN 指定）')
    report.host = { cli: located.cli, version: located.version, floor, detectedCompatible: located.version === 'unknown' ? null : isAtLeastText(located.version, floor), pluginVersion }
    tmp = await mkdtemp(join(tmpdir(), 'psp-host-smoke-'))
    const env = { ...process.env, DSH_HOME: tmp }
    delete env.PSTACK_PLUS_HOME

    let init = await runCli(located.cli, ['--profile', 'smoke', '--from-default-profile', 'web', '--dump-config'], env)
    if (init.code !== 0) {
      init = await runCli(located.cli, ['--profile', 'smoke', 'web', '--dump-config'], env)
    }
    if (init.code !== 0) throw new Error(`创建隔离 profile 失败: ${redact(init.stderr || init.stdout).slice(-500)}`)
    const pluginRef = `file:${ROOT.replace(/\\/g, '/')}`
    const added = await runCli(located.cli, ['plugin', '--profile', 'smoke', 'add', pluginRef], env, 90000)
    if (added.code !== 0) throw new Error(`安装插件失败: ${redact(added.stderr || added.stdout).slice(-500)}`)

    child = spawnCli(located.cli, ['--profile', 'smoke', '--no-open', '--port', '0', '--host', '127.0.0.1'], { env })
    let out = ''
    let err = ''
    const url = await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 dsh web 启动超时: ${redact(err || out).slice(-500)}`)), args.timeoutMs)
      const onData = (c) => {
        const text = String(c)
        out += text
        const m = WEB_RE.exec(out)
        if (m) { clearTimeout(timer); resolvePromise(m[1]) }
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', (c) => { err += String(c) })
      child.on('error', (e) => { clearTimeout(timer); reject(e) })
      child.on('exit', (code) => { if (!WEB_RE.test(out)) { clearTimeout(timer); reject(new Error(`dsh web 提前退出 code=${code}: ${redact(err || out).slice(-500)}`)) } })
    })
    const originUrl = url.replace(/\/\?token=.*$/, '')
    const base = originUrl

    const summary = await waitForApi(base, Math.min(30000, args.timeoutMs))
    check('summary.plugin', summary.plugin?.id === 'dsh-pstack-plus' && summary.plugin?.version === pluginVersion, `version=${summary.plugin?.version}`, checks)
    const hostVer = summary.host?.version
    check('summary.host_version', hostVer && hostVer !== 'unknown' && (located.version === 'unknown' || hostVer === located.version), `host=${hostVer}`, checks)
    check('summary.mode_ok', summary.mode?.overall === 'ok', `mode=${summary.mode?.overall}`, checks)
    check('summary.presets', Array.isArray(summary.presets?.registered) && summary.presets.registered.includes('pstack-readonly'),
      `presets=${(summary.presets?.registered ?? []).join(',')}`, checks)
    check('summary.capabilities', ['tools', 'toolsRestrict', 'commands', 'skills', 'systemPrompt', 'webServer'].every((k) => summary.host?.capabilities?.[k] === true),
      `caps=${Object.keys(summary.host?.capabilities ?? {}).filter((k) => summary.host.capabilities[k]).join(',')}`, checks)
    check('summary.tool_restriction', summary.workflow?.restrictNativeTools === true && summary.workflow?.toolRestriction?.apiAvailable === true
      && Array.isArray(summary.workflow.toolRestriction.deniedTools) && summary.workflow.toolRestriction.deniedTools.includes('subagent'),
    `toolRestriction=${JSON.stringify(summary.workflow?.toolRestriction ?? null)}`, checks)

    const doctor = await getJson(base, '/api/pstack-plus/doctor')
    const dchecks = doctor.json?.data?.checks ?? []
    const byId = Object.fromEntries(dchecks.map((c) => [c.id, c]))
    check('doctor.host_version', doctor.status === 200 && byId['host.version']?.status === 'ok', byId['host.version']?.detail, checks)
    check('doctor.capabilities', ['tools', 'commands', 'skills', 'systemPrompt', 'llm', 'subagents', 'webServer'].every((k) => (byId['host.capabilities']?.detail ?? '').includes(k)),
      byId['host.capabilities']?.detail, checks)
    check('doctor.web_api', byId['web.api']?.status === 'ok', byId['web.api']?.detail, checks)
    check('doctor.tool_restriction', ['ok', 'warn', 'skipped'].includes(byId['workflow.toolRestriction']?.status), byId['workflow.toolRestriction']?.detail, checks)
    check('doctor.skills_60', byId.skills?.status === 'ok' && (byId.skills?.detail ?? '').includes('60 个技能'), byId.skills?.detail, checks)

    const skills = await getJson(base, '/api/pstack-plus/skills')
    check('skills.api', skills.status === 200 && skills.json?.data?.skills?.length === 60 && Boolean(skills.json?.data?.compiledHash),
      `count=${skills.json?.data?.skills?.length} hash=${skills.json?.data?.compiledHash}`, checks)
    const catalog = await getJson(base, '/api/pstack-plus/catalog')
    const roles = await getJson(base, '/api/pstack-plus/roles')
    check('catalog.api', catalog.status === 200 && catalog.json?.data?.ok === true, `status=${catalog.status}`, checks)
    check('roles.api', roles.status === 200 && roles.json?.data?.resolved?.roles?.length === 9, `resolved=${roles.json?.data?.resolved?.roles?.length}`, checks)

    await assertHostIntegrity(url, base, tmp, hostVer, checks)

    const failed = checks.filter((c) => !c.ok)
    passed = failed.length === 0
    report.ok = passed
    if (!passed) report.failed = failed
  } catch (e) {
    report.ok = false
    report.error = redact(e instanceof Error ? e.message : String(e))
  } finally {
    if (child) { killTree(child); await new Promise((r) => setTimeout(r, process.platform === 'win32' ? 800 : 300)) }
    report.elapsedMs = Date.now() - started
    const keep = args.keep || !passed
    if (tmp) {
      report.tempDir = keep ? tmp : undefined
      if (!keep) { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch { /* ignore */ } }
    }
    if (args.json) console.log(JSON.stringify(report, null, 2))
    else {
      for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `: ${redact(c.detail)}` : ''}`)
      if (report.error) console.log(`✗ smoke error: ${redact(report.error)}`)
      console.log(`[host-smoke] ${report.ok ? 'PASS' : 'FAIL'} (${report.elapsedMs}ms)${report.tempDir ? ` temp=${report.tempDir}` : ''}`)
    }
    process.exitCode = report.ok ? 0 : 1
  }
}

void main()