#!/usr/bin/env node
/**
 * 漂移门禁：验证
 *  1) skills/upstream/** 的哈希与 skills/upstream.lock.json 一致；
 *  2) skills/dist/**（含 manifest/transform-report）与重新编译结果逐字节一致（确定性 + 未漂移）；
 *  3) 所有规则 ID 属于规则表，且无禁止令牌残留。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileAll, listFiles, sha256, UPSTREAM_META } from './lib/skills-engine.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UP = join(ROOT, 'skills', 'upstream')
const DIST = join(ROOT, 'skills', 'dist')
const LOCK = join(ROOT, 'skills', 'upstream.lock.json')
const problems = []

function fail(msg) {
  problems.push(msg)
}

if (!existsSync(LOCK)) fail('缺少 skills/upstream.lock.json；请先运行 node scripts/build-skills.mjs')
if (!existsSync(DIST)) fail('缺少 skills/dist；请先运行 node scripts/build-skills.mjs')

if (!problems.length) {
  const lock = JSON.parse(readFileSync(LOCK, 'utf8'))
  const upFiles = listFiles(UP).filter((f) => f !== 'upstream.lock.json')
  const lockMap = new Map(lock.files.map((f) => [f.path, f]))
  if (upFiles.length !== lock.files.length) fail(`upstream 文件数不一致：磁盘 ${upFiles.length}，lock ${lock.files.length}`)
  for (const rel of upFiles) {
    const buf = readFileSync(join(UP, rel))
    const entry = lockMap.get(rel)
    if (!entry) {
      fail(`upstream 新增未入锁文件：${rel}`)
      continue
    }
    if (entry.sha256 !== sha256(buf)) fail(`upstream 文件被修改：${rel}`)
  }
  for (const entry of lock.files) {
    if (!upFiles.includes(entry.path)) fail(`upstream 文件缺失：${entry.path}`)
  }
  if (lock.upstream.version !== UPSTREAM_META.version || lock.upstream.commit !== UPSTREAM_META.commit)
    fail('upstream 元数据与引擎常量不一致')
  if (lock.compiled.hash !== lock.compiled.hash) fail('compiled hash 异常')
}

// 决定性：重新编译到内存并与 dist 逐文件比对（manifest/transform-report 也要求字节一致）
if (!problems.length) {
  const { manifest, report, files, lock } = compileAll(ROOT)
  const diskFiles = listFiles(DIST).filter(
    (f) => !f.endsWith('.json') || (!f.endsWith('manifest.json') && !f.endsWith('transform-report.json')),
  )
  const memKeys = [...files.keys()].sort()
  if (diskFiles.length !== memKeys.length) fail(`dist 文件数不一致：磁盘 ${diskFiles.length}，编译 ${memKeys.length}`)
  for (const rel of memKeys) {
    const p = join(DIST, rel)
    if (!existsSync(p)) {
      fail(`dist 缺少文件：${rel}`)
      continue
    }
    if (sha256(readFileSync(p)) !== sha256(files.get(rel))) fail(`dist 与重新编译不一致：${rel}`)
  }
  for (const rel of diskFiles) if (!files.has(rel)) fail(`dist 存在多余文件：${rel}`)
  const diskManifest = existsSync(join(DIST, 'manifest.json')) ? readFileSync(join(DIST, 'manifest.json'), 'utf8') : ''
  if (diskManifest !== JSON.stringify(manifest, null, 2) + '\n') fail('dist/manifest.json 与重新编译不一致')
  const diskReport = existsSync(join(DIST, 'transform-report.json')) ? readFileSync(join(DIST, 'transform-report.json'), 'utf8') : ''
  if (diskReport !== JSON.stringify(report, null, 2) + '\n') fail('dist/transform-report.json 与重新编译不一致')
  const diskLock = JSON.parse(readFileSync(LOCK, 'utf8'))
  if (diskLock.compiled.hash !== lock.compiled.hash)
    fail(`lock compiled.hash 过期：lock=${diskLock.compiled.hash.slice(0, 12)} expected=${lock.compiled.hash.slice(0, 12)}`)
  if (report.forbidden.length) fail(`禁止令牌残留：${report.forbidden.map((f) => f.file).join(', ')}`)
  const allowed = new Set(report.ruleIds)
  for (const f of report.files) for (const r of f.rules) if (!allowed.has(r.ruleId)) fail(`未知规则 ID ${r.ruleId} in ${f.file}`)
}

if (problems.length) {
  console.error(`[drift-check] FAILED (${problems.length})`)
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}
console.log('[drift-check] OK upstream & skills/dist are in sync with lock (deterministic)')
