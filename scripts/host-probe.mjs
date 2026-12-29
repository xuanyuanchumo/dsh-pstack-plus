#!/usr/bin/env node
/**
 * 本机 DSH 宿主探针：定位桌面/CLI 安装、读取 app.asar 版本并校验宿主下界（不设上界）。
 * 用法：node scripts/host-probe.mjs [--json] [--strict] [--bin <dsh-cli>] [--exe <desktop-exe>]
 * 退出码：0 探测完成（--strict 下要求找到且版本满足下界）；1 --strict 失败；2 用法错误。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { locateHost, isAtLeastText, readPluginFloor } from './host-cli.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function probeLocalHost(opts = {}) {
  const floor = readPluginFloor(join(ROOT, 'package.json'))
  const located = locateHost(opts)
  const compatible = located.version === 'unknown' ? null : isAtLeastText(located.version, floor)
  let pluginVersion = null
  try {
    pluginVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? null
  } catch {
    /* ignore */
  }
  return {
    ok: located.found && compatible !== false,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    floor,
    pluginVersion,
    hostVersion: located.version,
    compatible,
    found: located.found,
    cli: located.cli,
    exe: located.exe,
    appRoot: located.appRoot,
    source: located.source,
  }
}

function parseArgs(argv) {
  const out = { json: false, strict: false, bin: undefined, exe: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--strict') out.strict = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--bin' || a === '--exe') {
      const v = argv[++i]
      if (!v) throw new Error(`${a} 需要路径参数`)
      out[a.slice(2)] = v
    } else throw new Error(`未知参数：${a}`)
  }
  return out
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[host-probe] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log('用法: node scripts/host-probe.mjs [--json] [--strict] [--bin <dsh-cli>] [--exe <desktop-exe>]')
    return
  }
  const report = probeLocalHost({ bin: args.bin, exe: args.exe })
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(
      `[host-probe] DSH ${report.hostVersion} (${report.source ?? 'not-found'}) · node ${report.node} · 下界 ${report.floor}（无上界）`,
    )
    console.log(`  cli: ${report.cli ?? '—'}`)
    console.log(`  exe: ${report.exe ?? '—'}`)
    console.log(`  兼容: ${report.compatible === null ? '未知（宿主版本不可解析/未找到）' : report.compatible ? '是' : '否（低于下界）'}`)
  }
  if (args.strict && !report.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
