/** host-smoke 的进程/HTTP/断言工具函数（保持主脚本聚焦流程编排与结果输出）。 */
import { existsSync, readFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import { join } from 'node:path'

export const WEB_RE = /dsh web:\s*(http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/
export const redact = (s) => String(s ?? '').replace(/token=[^\s&"']+/gi, 'token=<redacted>')

export function spawnCli(cli, args, opts = {}) {
  const env = opts.env ?? process.env
  const stdio = opts.stdio ?? ['ignore', 'pipe', 'pipe']
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli)) {
    const line = `"${cli}" ${args.map((a) => `"${String(a).replace(/"/g, '""')}"`).join(' ')}`
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      env,
      stdio,
      windowsVerbatimArguments: true,
      windowsHide: true,
    })
  }
  return spawn(cli, args, { env, stdio, detached: process.platform !== 'win32' })
}

export function runCli(cli, args, env, timeoutMs = 45000) {
  return new Promise((resolvePromise) => {
    const child = spawnCli(cli, args, { env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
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
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? -1, stdout, stderr })
    })
  })
}

export function killTree(child) {
  if (!child || !child.pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          /* ignore */
        }
      }, 1500).unref()
    }
  } catch {
    /* ignore */
  }
}

export async function getJson(base, path, headers = {}) {
  const res = await fetch(base + path, { headers, signal: AbortSignal.timeout(15000) })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* ignore */
  }
  return { status: res.status, headers: res.headers, json, text }
}

export async function waitForApi(base, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastErr = 'not ready'
  let lastData = null
  while (Date.now() < deadline) {
    try {
      const r = await getJson(base, '/api/pstack-plus/summary')
      if (r.status === 200 && r.json?.ok) {
        lastData = r.json.data
        const ready =
          lastData?.skills?.total === 60 &&
          lastData?.skills?.compiledHash &&
          Array.isArray(lastData?.presets?.registered) &&
          lastData.presets.registered.includes('pstack-readonly') &&
          (lastData?.host?.presetsRegistered ?? []).includes('poteto-mode') &&
          lastData?.storage?.backend === 'storageDomain' &&
          lastData?.host?.capabilities?.typertRemote === true
        if (ready) return lastData
        lastErr = '插件初始化未完成（skills/presets/storageDomain/remote 尚未就绪）'
      } else lastErr = `HTTP ${r.status}`
    } catch (e) {
      lastErr = e.message
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`API 未就绪（${lastErr}: ${JSON.stringify({ host: lastData?.host ?? null, storage: lastData?.storage ?? null })}）`)
}

export function check(name, cond, detail, checks) {
  const ok = Boolean(cond)
  checks.push({ name, ok, ...(detail ? { detail: redact(detail) } : {}) })
  return ok
}

export function httpGetRaw(target, headers = {}) {
  const url = new URL(target)
  return new Promise((resolvePromise, reject) => {
    const req = http.get(url, { headers, timeout: 15000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () =>
        resolvePromise({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy(new Error('request timeout'))
    })
  })
}

export async function assertHostIntegrity(originUrl, base, dshHome, expectedHostVersion, checks) {
  const rootUrl = new URL(originUrl)
  const login = await httpGetRaw(rootUrl.href)
  const setCookie = Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : (login.headers['set-cookie'] ?? '')
  const cookie = setCookie.split(';')[0]
  const landing = login.status === 200 ? login : await httpGetRaw(new URL('/', rootUrl).href, cookie ? { cookie } : {})
  const html = landing.text
  check(
    'client.page',
    landing.status === 200 && html.includes('dsh-pstack-plus/client.js'),
    `login=${login.status} status=${landing.status} cookie=${Boolean(cookie)}`,
    checks,
  )
  const m = /(?:href|src)="(plugins\/\?\?[^"]*dsh-pstack-plus\/client\.js[^"]*)"/.exec(html)
  if (!m) {
    check('client.bundle', false, '根页面未引用插件客户端模块', checks)
    return
  }
  const bundleUrl = new URL(m[1].replace(/&amp;/g, '&'), rootUrl)
  const bundle = await fetch(bundleUrl, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(30000) })
  const js = await bundle.text()
  check(
    'client.bundle',
    bundle.status === 200 && js.includes('__ModuleLoader__.load') && js.includes("id: 'dsh-pstack-plus'") && js.includes('createClient'),
    `status=${bundle.status} bytes=${js.length}`,
    checks,
  )
  const requiredSlots = ['settings.section', 'conversation.session.header.actions', 'pstack-mode', 'sidebar.panellist']
  // 组合 bundle 含宿主自身的 conversation.input.left 插槽声明，不能对整包断言不存在；
  // 对隔离 profile 中实际安装的插件 dist/client.js 做精确断言。
  const installedPluginBundle = join(dshHome, 'profiles', 'smoke', 'node_modules', 'dsh-pstack-plus', 'dist', 'client.js')
  const pluginJs = existsSync(installedPluginBundle) ? readFileSync(installedPluginBundle, 'utf8') : ''
  check(
    'client.slots',
    requiredSlots.every((s) => js.includes(s)) &&
      pluginJs.length > 0 &&
      requiredSlots.every((s) => pluginJs.includes(s)) &&
      !pluginJs.includes('conversation.input.left'),
    `hasSlots=${requiredSlots.filter((s) => js.includes(s)).join(',')} pluginBytes=${pluginJs.length} pluginInputLeft=${pluginJs.includes('conversation.input.left')}`,
    checks,
  )
  check(
    'client.remote_transport',
    js.includes('remote.pstackPlus') || js.includes('pstackPlus'),
    'bundle contains Remote transport namespace',
    checks,
  )
  check(
    'client.repo_entry',
    js.includes('https://github.com/xuanyuanchumo/dsh-pstack-plus') &&
      js.includes(`https://github.com/xuanyuanchumo/dsh-pstack-plus/releases`) &&
      js.includes('https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz') &&
      js.includes('githubConnectionTimeoutMs') &&
      js.includes('ssh.github.com:443') &&
      js.includes('github-update-doctor.mjs') &&
      js.includes('noopener noreferrer'),
    'bundle contains GitHub link entry, repository metadata and update troubleshooting',
    checks,
  )

  const cat = await getJson(base, '/api/pstack-plus/catalog')
  check('api.catalog', cat.status === 200 && cat.json?.ok === true && Array.isArray(cat.json.data?.routes), `status=${cat.status}`, checks)
  const wf = await getJson(base, `/api/pstack-plus/settings`)
  check('api.settings', wf.status === 200 && wf.json?.data?.apiBase === '/api/pstack-plus', `status=${wf.status}`, checks)
  const unauthorized = await getJson(base, '/api/pstack-plus/roles', { origin: 'http://evil.example' })
  check('api.origin_guard', unauthorized.status === 403, `status=${unauthorized.status}`, checks)

  const logPath = join(dshHome, 'pstack-plus', 'logs', 'plugin.log')
  const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  check(
    'log.activated',
    /"msg":"plugin\.activated"/.test(logText) && logText.includes(`"host":"${expectedHostVersion}"`),
    `log=${existsSync(logPath)} chars=${logText.length}`,
    checks,
  )
  check('log.tools', /"msg":"tools\.registered"[^\n]*"count":7/.test(logText), 'tools.registered count=7', checks)
  check('log.skills_provider', /"msg":"skills\.provider_registered"/.test(logText), 'skills.provider_registered', checks)
  check('log.web_mounted', /"msg":"web\.api_mounted"/.test(logText), 'web.api_mounted', checks)
  check('log.storage_domain', /"msg":"storage\.domain_opened"/.test(logText), 'storage.domain_opened', checks)
  check('log.remote_registered', /"msg":"remote\.service_registered"/.test(logText), 'remote.service_registered', checks)
  check('log.no_bootstrap_failure', !/"msg":"plugin\.bootstrap_failed"/.test(logText), '无 bootstrap_failed', checks)
}
