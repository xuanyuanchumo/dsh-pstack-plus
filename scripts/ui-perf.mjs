#!/usr/bin/env node
/**
 * L7 UI 首屏渲染基准门禁（ADR-011）：以 PSTACK_UI_PERF_GATE=1 运行 tests/ui-perf.test.tsx，
 * 校验 tests/baselines/ui-perf.json 存在、预算 ≤120ms 且相对基线回归不超过 2.5x（含 +20ms 抖动垫）。
 * 用法：node scripts/ui-perf.mjs [--update]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_FILE = join(ROOT, 'tests', 'baselines', 'ui-perf.json')

function main() {
  const update = process.argv.includes('--update')
  if (!update && !existsSync(BASELINE_FILE)) {
    console.error('[ui-perf] 缺少 tests/baselines/ui-perf.json（运行 npm run perf:update）')
    process.exitCode = 1
    return
  }
  if (!update) {
    try {
      const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
      const value = baseline?.baseline?.overviewFirstRenderP95Ms
      if (baseline?.budgetMs !== 120 || typeof value !== 'number' || value > 120) {
        console.error('[ui-perf] tests/baselines/ui-perf.json 非法或超预算（需 budgetMs=120 且 overviewFirstRenderP95Ms≤120）')
        process.exitCode = 1
        return
      }
    } catch (e) {
      console.error(`[ui-perf] 读取基线失败: ${e instanceof Error ? e.message : String(e)}`)
      process.exitCode = 1
      return
    }
  }
  const vp = join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'vp.cmd' : 'vp')
  const env = { ...process.env, ...(update ? { PSTACK_UI_PERF_UPDATE: '1' } : { PSTACK_UI_PERF_GATE: '1' }) }
  const res = spawnSync(vp, ['test', 'run', 'tests/ui-perf.test.tsx'], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (res.status !== 0) {
    console.error(`[ui-perf] FAIL (exit=${res.status ?? 'null'})`)
    process.exitCode = 1
    return
  }
  const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) : null
  console.log(`[ui-perf] OK overviewFirstRenderP95Ms=${baseline?.baseline?.overviewFirstRenderP95Ms} (预算 ${baseline?.budgetMs ?? 120}ms)`)
}

main()
