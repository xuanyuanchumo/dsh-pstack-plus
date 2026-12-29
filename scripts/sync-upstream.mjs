#!/usr/bin/env node
/**
 * 上游同步辅助：从本地 pstack 检出目录复制只读资产到 skills/upstream/（保留目录结构）。
 * 不自动改写版本元数据与锁文件：同步后请核对 skills/transform-rules.json（如有新文件需加规则），
 * 更新 scripts/lib/skills-engine.mjs 的 UPSTREAM_META，再运行 node scripts/build-skills.mjs 重新生成锁与 dist。
 * 用法：node scripts/sync-upstream.mjs --from <pstack 根目录> [--dry-run]
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UP = join(ROOT, 'skills', 'upstream')
const ALLOW_TOP = new Set(['skills', 'agents', 'plugin.json', 'LICENSE'])

function parseArgs(argv) {
  const out = { from: process.env.PSTACK_UPSTREAM_DIR || '', dryRun: false, force: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--from') out.from = argv[++i] ?? ''
    else if (argv[i] === '--dry-run') out.dryRun = true
    else if (argv[i] === '--force') out.force = true
  }
  return out
}

function collect(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.git' || name === 'node_modules' || name === '.DS_Store') continue
    const abs = join(dir, name)
    const st = statSync(abs)
    if (st.isDirectory()) collect(abs, base, out)
    else out.push(relative(base, abs).split('\\').join('/'))
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.from) {
    console.error('[sync-upstream] 缺少 --from <pstack 目录>（或设置 PSTACK_UPSTREAM_DIR）')
    process.exit(2)
  }
  const src = resolve(args.from)
  if (!existsSync(src)) {
    console.error(`[sync-upstream] 源目录不存在: ${src}`)
    process.exit(2)
  }
  const entries = readdirSync(src).filter((n) => ALLOW_TOP.has(n))
  if (!entries.includes('skills')) {
    console.error(`[sync-upstream] 源目录缺少 skills/: ${src}`)
    process.exit(2)
  }
  const files = []
  for (const top of entries) {
    const abs = join(src, top)
    if (statSync(abs).isDirectory()) for (const rel of collect(abs)) files.push(`${top}/${rel}`)
    else files.push(top)
  }
  if (!files.length) {
    console.error('[sync-upstream] 未发现可同步文件')
    process.exit(2)
  }
  const lockFile = join(ROOT, 'skills', 'upstream.lock.json')
  const lock = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')) : null
  const lockPaths = new Set((lock?.files ?? []).map((f) => f.path))
  const removed = [...lockPaths].filter((p) => !files.includes(p))
  if ((removed.length || files.some((f) => !lockPaths.has(f))) && !args.force) {
    console.warn(`[sync-upstream] 文件集合变化：新增 ${files.filter((f) => !lockPaths.has(f)).length}，移除 ${removed.length}`)
    console.warn('[sync-upstream] 请审阅 transform-rules.json 并用 --force 确认写入上游集合变化')
    if (removed.some((p) => existsSync(join(UP, p)))) {
      console.error('[sync-upstream] 已中止写入（避免静默删除上游文件）')
      process.exit(1)
    }
  }
  const changed = []
  for (const rel of files) {
    const from = join(src, rel)
    const to = join(UP, rel)
    const same = existsSync(to) && Buffer.compare(readFileSync(from), readFileSync(to)) === 0
    if (!same) changed.push(rel)
    if (!args.dryRun && !same) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
    }
  }
  if (!args.dryRun) {
    for (const rel of removed) {
      const to = join(UP, rel)
      if (existsSync(to)) rmSync(to, { force: true })
    }
  }
  console.log(`[sync-upstream] ${args.dryRun ? '(dry-run) ' : ''}files=${files.length} updated=${changed.length} removed=${removed.length}`)
  for (const rel of changed.slice(0, 30)) console.log(`  ~ ${rel}`)
  if (changed.length > 30) console.log(`  … 其余 ${changed.length - 30} 项`)
  console.log(
    '[sync-upstream] 下一步：更新 UPSTREAM_META（如版本/commit 变化）并运行 node scripts/build-skills.mjs && node scripts/drift-check.mjs',
  )
}

main()
