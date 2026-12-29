import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { analyzeLiveRun, buildHeadlessTask, shouldSkipLive } from '../scripts/e2e-live.mjs'
import { evaluateRuntimeMetrics, PERF_BUDGETS } from '../scripts/perf-metrics.mjs'
import { percentile } from '../scripts/lib/perf-fixture.mjs'

const LOG_OK = [
  '{"msg":"plugin.bootstrap","version":"0.5.0"}',
  '{"msg":"tools.registered","count":7}',
  '{"msg":"plugin.activated","version":"0.5.0","host":"0.3.0-rc.5"}',
  '{"msg":"plugin.disposed"}',
].join('\n')

test('L6 门控默认 SKIP；显式开关或 --live 放行', () => {
  const skip = shouldSkipLive({}, [])
  assert.equal(skip.skip, true)
  assert.match(skip.reason, /PSTACK_E2E_LIVE/)
  assert.equal(shouldSkipLive({ PSTACK_E2E_LIVE: '1' }, []).skip, false)
  assert.equal(shouldSkipLive({}, ['--live']).skip, false)
  assert.deepEqual(shouldSkipLive({ DEEPSEEK_API_KEY: 'x' }, []).credentialEnv, ['DEEPSEEK_API_KEY'])
  assert.equal(buildHeadlessTask('hi'), 'hi')
  assert.ok(buildHeadlessTask().includes('pstack_status'))
})

test('L6 输出/日志分析：成功、工具提及、缺失日志与失败隔离', () => {
  const ok = analyzeLiveRun('{"type":"text","text":"PONG"}\n', '', LOG_OK, 0)
  assert.equal(ok.ok, true)
  assert.equal(ok.metrics.events, 1)
  assert.equal(ok.metrics.pongSeen, true)
  const toolOnly = analyzeLiveRun('calling pstack_status\n', '', LOG_OK, 0)
  assert.equal(toolOnly.ok, true)
  assert.equal(toolOnly.metrics.toolMentioned, true)
  const noLog = analyzeLiveRun('PONG\n', '', '', 0)
  assert.equal(noLog.ok, false)
  assert.ok(noLog.checks.find((c) => c.name === 'plugin_activated').ok === false)
  const failed = analyzeLiveRun('PONG\n', 'boom', LOG_OK, 1)
  assert.equal(failed.ok, false)
  const bootstrapFail = analyzeLiveRun('PONG\n', '', `${LOG_OK}\n{"msg":"plugin.bootstrap_failed"}`, 0)
  assert.equal(bootstrapFail.ok, false)
  const noReply = analyzeLiveRun('', '', LOG_OK, 0)
  assert.equal(noReply.ok, false)
})

test('L7 评估：预算/回归缺失/非数值与正常通过', () => {
  const okMetrics = Object.fromEntries(Object.entries(PERF_BUDGETS).map(([k, v]) => [k, Math.min(v * 0.5, v === 0 ? 0 : v * 0.5)]))
  const baseline = { baseline: { ...okMetrics } }
  assert.deepEqual(evaluateRuntimeMetrics(okMetrics, baseline), [])
  const overBudget = { ...okMetrics, applyP95Ms: PERF_BUDGETS.applyP95Ms + 1 }
  assert.ok(evaluateRuntimeMetrics(overBudget, baseline).some((s) => s.includes('超预算')))
  const regressed = { ...okMetrics, applyP95Ms: Math.round(okMetrics.applyP95Ms * 2 * 1000) / 1000 }
  assert.ok(evaluateRuntimeMetrics(regressed, baseline).some((s) => s.includes('增长') || s.includes('回归上限')))
  // 亚毫秒抖动落在 2ms 噪声垫内不应误报
  const noisyMicro = { ...okMetrics, capabilityProbeP95Ms: 0.024, skillSearchMsPer60: 0.055 }
  const microBaseline = { baseline: { ...okMetrics, capabilityProbeP95Ms: 0.006, skillSearchMsPer60: 0.029 } }
  assert.deepEqual(evaluateRuntimeMetrics(noisyMicro, microBaseline), [])
  assert.ok(evaluateRuntimeMetrics({ ...okMetrics, statusP95Ms: undefined }, baseline).some((s) => s.includes('缺失')))
  assert.ok(evaluateRuntimeMetrics(okMetrics, {}).some((s) => s.includes('基线缺少')))
  assert.ok(
    evaluateRuntimeMetrics({ ...okMetrics, mountUnmountLeakCount: 1 }, { baseline: { ...okMetrics, mountUnmountLeakCount: 0 } }).some(
      (s) => s.includes('超预算') || s.includes('增长'),
    ),
  )
  assert.equal(percentile([5, 1, 3, 2, 4], 95), 5)
  assert.equal(percentile([], 95), 0)
})
