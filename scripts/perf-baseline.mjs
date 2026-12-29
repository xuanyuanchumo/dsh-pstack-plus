#!/usr/bin/env node
/**
 * 性能基线门禁（NFR-TEST-02 / NFR-PERF-03）：确定性检查客户端 bundle 体积与 gzip 预算。
 * 用法：node scripts/perf-baseline.mjs [--update]
 * - 默认：对比 tests/baselines/bundle-size.json，超预算或较基线增长 >15% 即失败
 * - --update：按当前 dist/client.js 写入基线（需在提交说明写明原因）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_FILE = join(ROOT, 'tests', 'baselines', 'bundle-size.json')
const TOLERANCE = 1.15

export const BUNDLE_BUDGETS = Object.freeze({
  gzipBytes: 120 * 1024,
  cssBytes: 25 * 1024,
})

/** 从 dist/client.js 计算字节、gzip 与头注释中的 code/CSS 字节统计。 */
export function computeBundleMetrics(bundle) {
  const buf = Buffer.from(bundle, 'utf8')
  const header = /\/\* version: [^|]+ \| code: (\d+) \| css: (\d+) \|/.exec(bundle)
  return {
    totalBytes: buf.length,
    gzipBytes: gzipSync(buf, { level: 9 }).length,
    codeBytes: header ? Number(header[1]) : null,
    cssBytes: header ? Number(header[2]) : null,
  }
}

/** 按预算与基线容差评估，返回失败原因列表（空数组表示通过）。 */
export function evaluateBundleMetrics(metrics, baseline, tolerance = TOLERANCE) {
  const failures = []
  for (const key of ['gzipBytes', 'cssBytes']) {
    const budget = BUNDLE_BUDGETS[key]
    if (typeof metrics[key] !== 'number') {
      failures.push(`${key} 缺失（无法从 bundle 统计）`)
      continue
    }
    if (metrics[key] > budget) failures.push(`${key}=${metrics[key]} 超预算 ${budget}`)
    const base = baseline?.baseline?.[key]
    if (typeof base !== 'number') failures.push(`基线缺少 ${key}（运行 npm run perf:update 生成）`)
    else if (metrics[key] > Math.ceil(base * tolerance)) {
      failures.push(`${key}=${metrics[key]} 较基线 ${base} 增长超过 ${Math.round((tolerance - 1) * 100)}%`)
    }
  }
  return failures
}

function main() {
  const update = process.argv.includes('--update')
  const bundleFile = join(ROOT, 'dist', 'client.js')
  if (!existsSync(bundleFile)) {
    console.error('[perf-baseline] 缺少 dist/client.js，请先运行 npm run build:client')
    process.exitCode = 1
    return
  }
  const metrics = computeBundleMetrics(readFileSync(bundleFile, 'utf8'))
  if (update) {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    const baseline = {
      version: 1,
      pluginVersion: pkg.version,
      measurement: 'dist/client.js utf8 bytes + zlib gzip level 9 + code/css bytes parsed from bundle header',
      tolerance: TOLERANCE,
      budgets: BUNDLE_BUDGETS,
      baseline: metrics,
    }
    mkdirSync(dirname(BASELINE_FILE), { recursive: true })
    writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`)
    console.log(`[perf-baseline] wrote tests/baselines/bundle-size.json: ${JSON.stringify(metrics)}`)
    return
  }
  if (!existsSync(BASELINE_FILE)) {
    console.error('[perf-baseline] 缺少 tests/baselines/bundle-size.json（运行 npm run perf:update）')
    process.exitCode = 1
    return
  }
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
  const failures = evaluateBundleMetrics(metrics, baseline)
  if (failures.length) {
    console.error(`[perf-baseline] FAIL: ${failures.join('; ')}`)
    process.exitCode = 1
    return
  }
  console.log(
    `[perf-baseline] OK bundle=${metrics.totalBytes}B gzip=${metrics.gzipBytes}B (预算 ${BUNDLE_BUDGETS.gzipBytes}) css=${metrics.cssBytes}B (预算 ${BUNDLE_BUDGETS.cssBytes})`,
  )
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
