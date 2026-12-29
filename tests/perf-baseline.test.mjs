import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { BUNDLE_BUDGETS, computeBundleMetrics, evaluateBundleMetrics } from '../scripts/perf-baseline.mjs'

test('bundle 性能基线：解析 header、gzip 统计、预算与 15% 回归门禁', () => {
  const bundle = '/* version: 0.4.0 | code: 12 | css: 34 | source: test */\n' + "console.log('bundle')\n".repeat(50)
  const metrics = computeBundleMetrics(bundle)
  assert.equal(metrics.codeBytes, 12)
  assert.equal(metrics.cssBytes, 34)
  assert.equal(metrics.totalBytes, Buffer.byteLength(bundle, 'utf8'))
  assert.ok(metrics.gzipBytes > 0 && metrics.gzipBytes < metrics.totalBytes)

  const baseline = { baseline: { gzipBytes: metrics.gzipBytes, cssBytes: metrics.cssBytes } }
  assert.deepEqual(evaluateBundleMetrics(metrics, baseline), [])
  assert.ok(evaluateBundleMetrics({ ...metrics, gzipBytes: BUNDLE_BUDGETS.gzipBytes + 1 }, baseline).some((s) => s.includes('超预算')))
  assert.ok(evaluateBundleMetrics({ ...metrics, cssBytes: metrics.cssBytes + 10 }, baseline).some((s) => s.includes('较基线')))
  assert.ok(evaluateBundleMetrics(metrics, {}).some((s) => s.includes('基线缺少')))
  assert.ok(evaluateBundleMetrics({ ...metrics, cssBytes: null }, baseline).some((s) => s.includes('缺失')))
})
