#!/usr/bin/env node
/**
 * 真实宿主验证「从 GitHub Release 安装」：
 * 默认按本地 package.json 版本拼出 GitHub Release tarball URL，交给 host-smoke 的 --install 走完整隔离安装+真机起动+断言。
 * 可用 PSTACK_GITHUB_SPEC 覆盖为 GitHub 源码 ref（如 github:xuanyuanchumo/dsh-pstack-plus#vX.Y.Z）或本地 tgz 路径。
 * 用法：node scripts/host-github-smoke.mjs [--keep] [--json] [--bin <dsh-cli>] [--timeout-ms 60000]
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function releaseBaseUrl(pkg) {
  const raw = pkg.repository?.url ?? ''
  const m = /github\.com[/:]([^/]+)\/([^/#.]+?)(?:\.git)?$/.exec(raw)
  if (m) return `https://github.com/${m[1]}/${m[2]}`
  return 'https://github.com/xuanyuanchumo/dsh-pstack-plus'
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const tag = `v${pkg.version}`
const spec = process.env.PSTACK_GITHUB_SPEC || `${releaseBaseUrl(pkg)}/releases/download/${tag}/${pkg.name}-${pkg.version}.tgz`
const forwarded = ['--install', spec, ...process.argv.slice(2)]
console.error(`[host-github-smoke] install spec: ${spec}`)
const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'host-smoke.mjs'), ...forwarded], { stdio: 'inherit' })
process.exit(r.status ?? 1)
