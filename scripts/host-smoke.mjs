#!/usr/bin/env node
/**
 * 真实 DSH Web 宿主隔离冒烟（不污染用户 ~/.dsh/profile）：
 * 隔离 DSH_HOME → 创建 profile → 安装本插件（file:）→ 启动 `dsh web --port 0` →
 * 校验 Web API/诊断/技能/模型目录/角色/storageDomain/Typert Remote/客户端模块包/插件日志 → 清理进程与临时目录。
 * 用法：node scripts/host-smoke.mjs [--keep] [--json] [--bin <dsh-cli>] [--timeout-ms 60000]
 * 退出码：0 全部断言通过；1 冒烟失败（保留临时目录便于诊断，输出已脱敏）。
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateHost, isAtLeastText, readPluginFloor } from './host-cli.mjs'
import { WEB_RE, assertHostIntegrity, check, getJson, killTree, redact, runCli, spawnCli, waitForApi } from './lib/host-smoke-utils.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = { keep: false, json: false, bin: undefined, timeoutMs: 60000, install: undefined, allowBuild: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--keep') out.keep = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--bin' || a === '--timeout-ms' || a === '--install' || a === '--allow-build') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} 需要参数`)
      if (a === '--bin') out.bin = v
      else if (a === '--install') out.install = v
      else if (a === '--allow-build') out.allowBuild = v
      else out.timeoutMs = Math.max(5000, Number(v) || 60000)
    } else throw new Error(`未知参数：${a}`)
  }
  return out
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[host-smoke] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(
      '用法: node scripts/host-smoke.mjs [--keep] [--json] [--bin <dsh-cli>] [--timeout-ms 60000]\n' +
        '                               [--install <file:path|github:owner/repo#ref|git+file:///...#sha|https://...tgz>] [--allow-build <pnpm-key>]',
    )
    return
  }
  const started = Date.now()
  const checks = []
  let tmp = null
  let child = null
  let passed = false
  const report = { ok: false, host: {}, checks, elapsedMs: 0 }

  try {
    const isLocalSpec = !args.install || args.install.startsWith('file:')
    if (isLocalSpec) {
      for (const f of ['dist/host/index.js', 'dist/client.js', 'skills/dist/manifest.json']) {
        if (!existsSync(join(ROOT, f))) throw new Error(`缺少构建产物 ${f}（先运行 npm run build）`)
      }
    }
    const floor = readPluginFloor(join(ROOT, 'package.json'))
    const pluginVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
    const located = locateHost({ bin: args.bin })
    if (!located.cli) throw new Error('未找到 dsh CLI（可用 --bin 或 DSH_BIN 指定）')
    report.host = {
      cli: located.cli,
      version: located.version,
      floor,
      detectedCompatible: located.version === 'unknown' ? null : isAtLeastText(located.version, floor),
      pluginVersion,
    }
    tmp = await mkdtemp(join(tmpdir(), 'psp-host-smoke-'))
    const env = { ...process.env, DSH_HOME: tmp }
    delete env.PSTACK_PLUS_HOME

    let init = await runCli(located.cli, ['--profile', 'smoke', '--from-default-profile', 'web', '--dump-config'], env)
    if (init.code !== 0) init = await runCli(located.cli, ['--profile', 'smoke', 'web', '--dump-config'], env)
    if (init.code !== 0) throw new Error(`创建隔离 profile 失败: ${redact(init.stderr || init.stdout).slice(-500)}`)
    let installSpec = `file:${ROOT.replace(/\\/g, '/')}`
    if (args.install) {
      const localTgz = resolve(args.install)
      installSpec = args.install.endsWith('.tgz') && existsSync(localTgz) ? localTgz : args.install
    }
    if (args.allowBuild) {
      const wsPath = join(tmp, 'profiles', 'smoke', 'pnpm-workspace.yaml')
      let ws = existsSync(wsPath) ? readFileSync(wsPath, 'utf8') : 'packages:\n  - .\n'
      if (!/^allowBuilds:/m.test(ws)) ws = `${ws.trimEnd()}\n\nallowBuilds:\n`
      ws = `${ws.trimEnd()}\n  ${JSON.stringify(args.allowBuild)}: true\n`
      writeFileSync(wsPath, ws, 'utf8')
    }
    const added = await runCli(located.cli, ['plugin', '--profile', 'smoke', 'add', installSpec], env, args.install ? 240000 : 90000)
    if (added.code !== 0) {
      const text = redact(`${added.stderr || ''}\n${added.stdout || ''}`).trim()
      const allowKey = /allowBuilds:\s*\r?\n\s*(.+?):\s*true(?:\r?\n|$)/
        .exec(text)?.[1]
        ?.trim()
        .replace(/^["']|["']$/g, '')
      const hint = allowKey ? `\n检测到 pnpm allowBuilds 键：${allowKey}\n可用 --allow-build "${allowKey}" 写入隔离 profile 后重试` : ''
      throw new Error(`安装插件失败: ${text.slice(-700)}${hint}`)
    }

    child = spawnCli(located.cli, ['--profile', 'smoke', '--no-open', '--port', '0', '--host', '127.0.0.1'], { env })
    let out = ''
    let err = ''
    const url = await new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 dsh web 启动超时: ${redact(err || out).slice(-500)}`)), args.timeoutMs)
      const onData = (c) => {
        out += String(c)
        const m = WEB_RE.exec(out)
        if (m) {
          clearTimeout(timer)
          resolvePromise(m[1])
        }
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', (c) => {
        err += String(c)
      })
      child.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.on('exit', (code) => {
        if (!WEB_RE.test(out)) {
          clearTimeout(timer)
          reject(new Error(`dsh web 提前退出 code=${code}: ${redact(err || out).slice(-500)}`))
        }
      })
    })
    const originUrl = url.replace(/\/\?token=.*$/, '')
    const base = originUrl

    const summary = await waitForApi(base, Math.min(30000, args.timeoutMs))
    check(
      'summary.plugin',
      summary.plugin?.id === 'dsh-pstack-plus' && summary.plugin?.version === pluginVersion,
      `version=${summary.plugin?.version}`,
      checks,
    )
    check(
      'summary.repo_info',
      summary.plugin?.repository?.url === 'https://github.com/xuanyuanchumo/dsh-pstack-plus' &&
        summary.plugin?.repository?.releasesUrl === 'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases' &&
        summary.plugin?.repository?.releaseTarballUrl ===
          'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz' &&
        summary.plugin?.license === 'MIT',
      `repo=${summary.plugin?.repository?.url ?? 'missing'} license=${summary.plugin?.license ?? 'missing'}`,
      checks,
    )
    const hostVer = summary.host?.version
    check(
      'summary.host_version',
      hostVer && hostVer !== 'unknown' && (located.version === 'unknown' || hostVer === located.version),
      `host=${hostVer}`,
      checks,
    )
    check('summary.mode_ok', summary.mode?.overall === 'ok', `mode=${summary.mode?.overall}`, checks)
    check(
      'summary.presets',
      Array.isArray(summary.presets?.registered) && summary.presets.registered.includes('pstack-readonly'),
      `presets=${(summary.presets?.registered ?? []).join(',')}`,
      checks,
    )
    check(
      'summary.preset_strategy',
      summary.presets?.delegate?.strategy === 'prompt-fallback' &&
        Array.isArray(summary.presets.delegate.promptFallbackPresets) &&
        summary.presets.delegate.promptFallbackPresets.includes('poteto-agent') &&
        summary.presets.delegate.promptFallbackPresets.includes('pstack-readonly'),
      `delegate=${JSON.stringify(summary.presets?.delegate ?? null)}`,
      checks,
    )
    check(
      'summary.storage_domain',
      summary.storage?.backend === 'storageDomain' && summary.host?.storageBackend === 'storageDomain',
      `storage=${JSON.stringify(summary.storage ?? null)} hostBackend=${summary.host?.storageBackend}`,
      checks,
    )
    check(
      'summary.capabilities',
      ['tools', 'toolsRestrict', 'commands', 'skills', 'systemPrompt', 'webServer', 'storageDomain', 'typertRemote'].every(
        (k) => summary.host?.capabilities?.[k] === true,
      ),
      `caps=${Object.keys(summary.host?.capabilities ?? {})
        .filter((k) => summary.host.capabilities[k])
        .join(',')}`,
      checks,
    )
    check(
      'summary.tool_restriction',
      summary.workflow?.restrictNativeTools === true &&
        summary.workflow?.toolRestriction?.apiAvailable === true &&
        Array.isArray(summary.workflow.toolRestriction.deniedTools) &&
        summary.workflow.toolRestriction.deniedTools.includes('subagent'),
      `toolRestriction=${JSON.stringify(summary.workflow?.toolRestriction ?? null)}`,
      checks,
    )

    const doctor = await getJson(base, '/api/pstack-plus/doctor')
    const dchecks = doctor.json?.data?.checks ?? []
    const byId = Object.fromEntries(dchecks.map((c) => [c.id, c]))
    check('doctor.host_version', doctor.status === 200 && byId['host.version']?.status === 'ok', byId['host.version']?.detail, checks)
    check(
      'doctor.capabilities',
      ['tools', 'commands', 'skills', 'systemPrompt', 'llm', 'subagents', 'webServer', 'storageDomain', 'typertGateway'].every((k) =>
        (byId['host.capabilities']?.detail ?? '').includes(k),
      ),
      byId['host.capabilities']?.detail,
      checks,
    )
    check('doctor.storage_domain', byId['storage.domain']?.status === 'ok', byId['storage.domain']?.detail, checks)
    check(
      'doctor.presets',
      byId.presets?.status === 'ok' && (byId.presets?.detail ?? '').includes('prompt-fallback=['),
      byId.presets?.detail,
      checks,
    )
    check('doctor.web_api', byId['web.api']?.status === 'ok', byId['web.api']?.detail, checks)
    check(
      'doctor.tool_restriction',
      ['ok', 'warn', 'skipped'].includes(byId['workflow.toolRestriction']?.status),
      byId['workflow.toolRestriction']?.detail,
      checks,
    )
    check(
      'doctor.skills_60',
      byId.skills?.status === 'ok' && (byId.skills?.detail ?? '').includes('60 个技能'),
      byId.skills?.detail,
      checks,
    )

    const skills = await getJson(base, '/api/pstack-plus/skills')
    check(
      'skills.api',
      skills.status === 200 && skills.json?.data?.skills?.length === 60 && Boolean(skills.json?.data?.compiledHash),
      `count=${skills.json?.data?.skills?.length} hash=${skills.json?.data?.compiledHash}`,
      checks,
    )
    const catalog = await getJson(base, '/api/pstack-plus/catalog')
    const roles = await getJson(base, '/api/pstack-plus/roles')
    check('catalog.api', catalog.status === 200 && catalog.json?.data?.ok === true, `status=${catalog.status}`, checks)
    check(
      'roles.api',
      roles.status === 200 && roles.json?.data?.resolved?.roles?.length === 9,
      `resolved=${roles.json?.data?.resolved?.roles?.length}`,
      checks,
    )

    await assertHostIntegrity(url, base, tmp, hostVer, checks)

    const failed = checks.filter((c) => !c.ok)
    passed = failed.length === 0
    report.ok = passed
    if (!passed) report.failed = failed
  } catch (e) {
    report.ok = false
    report.error = redact(e instanceof Error ? e.message : String(e))
  } finally {
    if (child) {
      killTree(child)
      await new Promise((r) => setTimeout(r, process.platform === 'win32' ? 800 : 300))
    }
    report.elapsedMs = Date.now() - started
    const keep = args.keep || !passed
    if (tmp) {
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
      for (const c of checks) console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `: ${redact(c.detail)}` : ''}`)
      if (report.error) console.log(`✗ smoke error: ${redact(report.error)}`)
      console.log(`[host-smoke] ${report.ok ? 'PASS' : 'FAIL'} (${report.elapsedMs}ms)${report.tempDir ? ` temp=${report.tempDir}` : ''}`)
    }
    process.exitCode = report.ok ? 0 : 1
  }
}

void main()
