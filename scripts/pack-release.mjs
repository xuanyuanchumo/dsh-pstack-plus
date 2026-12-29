#!/usr/bin/env node
/**
 * 生成可上传 GitHub Release 的预构建 DSH 插件 tarball：
 * - npm pack（触发 prepare 自包含构建）→ dist/ + skills/dist/ + manifest/patch 全量入包
 * - 生成版本化文件 `dsh-pstack-plus-<version>.tgz` 与稳定别名 `dsh-pstack-plus.tgz`
 * - 输出 SHA256SUMS 并校验证 tar 内容，供 DSH Desktop/CLI 从 GitHub Release URL 直接安装（无需构建权限）
 * 用法：node scripts/pack-release.mjs [--out <dir>] [--json]
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REQUIRED_TAR_ENTRIES = [
  'package/package.json',
  'package/dsh-plugin.json',
  'package/cordis.patch.yml',
  'package/dist/host/index.js',
  'package/dist/client.js',
  'package/skills/dist/manifest.json',
]

function parseArgs(argv) {
  const out = { outDir: join(ROOT, 'tests', 'artifacts', 'release'), json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--out') {
      const v = argv[++i]
      if (!v) throw new Error('--out 需要目录参数')
      out.outDir = resolve(v)
    } else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

function findNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  return candidates.find((p) => typeof p === 'string' && /\.c?js$/i.test(p) && existsSync(p))
}

function runNpmPack(outDir) {
  const args = ['pack', '--pack-destination', outDir]
  const npmCli = findNpmCli()
  const r = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd: ROOT, stdio: 'inherit' })
    : spawnSync(
        process.platform === 'win32' ? 'cmd.exe' : 'npm',
        process.platform === 'win32' ? ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`] : args,
        {
          cwd: ROOT,
          stdio: 'inherit',
        },
      )
  if (r.error) throw new Error(`npm pack 启动失败：${r.error.message}`)
  if (r.status !== 0) throw new Error(`npm pack 失败（exit=${r.status ?? 'signal'}）`)
}

function verifyTarEntries(tgz) {
  const r = spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8' })
  if (r.error || r.status !== 0) throw new Error(`无法读取 tarball 目录：${r.error?.message ?? r.stderr?.trim() ?? 'tar failed'}`)
  const entries = new Set(r.stdout.split(/\r?\n/).filter(Boolean))
  const missing = REQUIRED_TAR_ENTRIES.filter((e) => !entries.has(e))
  if (missing.length > 0) throw new Error(`tarball 缺少必要文件：${missing.join(', ')}`)
  return entries.size
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`[pack-release] ${e.message}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log('用法：node scripts/pack-release.mjs [--out <dir>] [--json]')
    return
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const versionedName = `${pkg.name}-${pkg.version}.tgz`
  const aliasName = `${pkg.name}.tgz`
  mkdirSync(args.outDir, { recursive: true })
  for (const name of [versionedName, aliasName, 'SHA256SUMS']) {
    const p = join(args.outDir, name)
    if (existsSync(p)) rmSync(p, { force: true })
  }
  runNpmPack(args.outDir)
  const versioned = join(args.outDir, versionedName)
  if (!existsSync(versioned)) throw new Error(`npm pack 未产出 ${versionedName}`)
  const entryCount = verifyTarEntries(versioned)
  const alias = join(args.outDir, aliasName)
  copyFileSync(versioned, alias)
  const files = [versioned, alias].map((p) => ({
    name: p.slice(args.outDir.length + 1).replace(/\\/g, '/'),
    bytes: readFileSync(p).length,
    sha256: sha256(p),
  }))
  writeFileSync(join(args.outDir, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}`).join('\n') + '\n', 'utf8')
  const report = { ok: true, name: pkg.name, version: pkg.version, outDir: args.outDir, tarEntries: entryCount, files }
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`[pack-release] OK ${pkg.name}@${pkg.version} entries=${entryCount}`)
    for (const f of files) console.log(`  ${f.name} ${f.bytes} bytes sha256=${f.sha256}`)
    console.log(`  SHA256SUMS -> ${join(args.outDir, 'SHA256SUMS')}`)
  }
}

try {
  main()
} catch (e) {
  console.error(`[pack-release] FAIL: ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
}
