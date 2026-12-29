#!/usr/bin/env node
/**
 * L7 运行时性能基线（NFR-PERF-01..05 / ADR-011）：
 * 计时类（p95）硬预算 + 基线回归 1.5x；内存/泄漏/CPU 走绝对预算门禁。
 * 测量实现见 scripts/lib/perf-runtime.mjs；本脚本负责评估、基线读写与 CLI。
 * 用法：node --expose-gc scripts/perf-metrics.mjs [--update] [--json] [--idle-ms 2000]
 * 退出码：0 通过；1 超预算/回归；2 参数错误。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT, round } from './lib/perf-fixture.mjs'
import { collectPerfMetrics } from './lib/perf-runtime.mjs'

const BASELINE_FILE = join(ROOT, 'tests', 'baselines', 'perf.json')
const TIMING_KEYS = new Set([
  'applyP95Ms',
  'capabilityProbeP95Ms',
  'rolesP95Ms',
  'statusP95Ms',
  'modelsP95Ms',
  'subagentPrecheckP95Ms',
  'skillCatalogViewMs',
  'skillSearchMsPer60',
  'disposeP95Ms',
])

export const PERF_BUDGETS = Object.freeze({
  applyP95Ms: 50,
  capabilityProbeP95Ms: 5,
  rolesP95Ms: 20,
  statusP95Ms: 50,
  modelsP95Ms: 800,
  subagentPrecheckP95Ms: 100,
  skillCatalogViewMs: 10,
  skillSearchMsPer60: 4,
  memoryDeltaMbAfter50Loops: 15,
  idleCpuPercent: 1,
  mountUnmountLeakCount: 0,
  disposeP95Ms: 500,
})
const TIMING_TOLERANCE = 1.5
/** 亚毫秒/低毫秒测量的绝对噪声垫：回归判定取 max(base×容差, base+噪声垫)，避免计时抖动误报。 */
const TIMING_NOISE_FLOOR_MS = 2

/** 按绝对预算 + 基线回归评估；返回失败原因（空数组通过）。 */
export function evaluateRuntimeMetrics(metrics, baseline, budgets = PERF_BUDGETS, timingTolerance = TIMING_TOLERANCE) {
  const failures = []
  const baseValues = baseline?.baseline ?? {}
  for (const [key, budget] of Object.entries(budgets)) {
    const value = metrics?.[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      failures.push(`${key} 缺失或非数值`)
      continue
    }
    const isTiming = TIMING_KEYS.has(key)
    if (value > budget) failures.push(`${key}=${value} 超预算 ${budget}`)
    const base = baseValues[key]
    if (typeof base !== 'number') {
      failures.push(`基线缺少 ${key}（运行 npm run perf:update）`)
      continue
    }
    if (isTiming && base > 0) {
      const limit = Math.max(round(base * timingTolerance, 3), round(base + TIMING_NOISE_FLOOR_MS, 3))
      if (value > limit) {
        failures.push(
          `${key}=${value} 较基线 ${base} 超过回归上限 ${limit}（容差 ${Math.round((timingTolerance - 1) * 100)}% 或噪声垫 ${TIMING_NOISE_FLOOR_MS}ms）`,
        )
      }
    }
    if (!isTiming && key !== 'idleCpuPercent' && value > base && key === 'mountUnmountLeakCount') {
      failures.push(`${key}=${value} 较基线 ${base} 增长`)
    }
  }
  return failures
}

function parseArgs(argv) {
  const out = { update: false, json: false, idleMs: Number(process.env.PSTACK_PERF_IDLE_MS) || 2000 }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--update') out.update = true
    else if (a === '--json') out.json = true
    else if (a === '--idle-ms') {
      const v = Number(argv[++i])
      if (!Number.isFinite(v) || v < 100) throw new Error('--idle-ms 需要 ≥100 的数值')
      out.idleMs = v
    } else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('用法: node --expose-gc scripts/perf-metrics.mjs [--update] [--json] [--idle-ms 2000]')
    return
  }
  const metrics = await collectPerfMetrics({ idleMs: args.idleMs })
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  if (args.update) {
    const baseline = {
      version: 1,
      pluginVersion: pkg.version,
      measurement:
        'p95 over repeated in-process fixtures (apply 50x, probe 200x, roles/status/skill-view 50x, models 5x, subagent 20x, dispose 50x); ' +
        'heapUsed delta after 50 summary calls; idle CPU via process.cpuUsage over idle window; --expose-gc',
      timingTolerance: TIMING_TOLERANCE,
      budgets: PERF_BUDGETS,
      baseline: metrics,
    }
    mkdirSync(dirname(BASELINE_FILE), { recursive: true })
    writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`)
    console.log(`[perf-metrics] wrote tests/baselines/perf.json: ${JSON.stringify(metrics)}`)
    return
  }
  if (!existsSync(BASELINE_FILE)) {
    console.error('[perf-metrics] 缺少 tests/baselines/perf.json（运行 npm run perf:update）')
    process.exitCode = 1
    return
  }
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
  const failures = evaluateRuntimeMetrics(metrics, baseline)
  if (args.json) console.log(JSON.stringify({ metrics, failures, baseline: baseline.baseline }, null, 2))
  if (failures.length) {
    console.error(`[perf-metrics] FAIL: ${failures.join('; ')}`)
    process.exitCode = 1
    return
  }
  console.log(
    `[perf-metrics] OK ${Object.entries(metrics)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ')}`,
  )
}

const isMain = process.argv[1] && join(dirname(fileURLToPath(import.meta.url)), 'perf-metrics.mjs') === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((e) => {
    console.error(`[perf-metrics] ERROR: ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 2
  })
}
