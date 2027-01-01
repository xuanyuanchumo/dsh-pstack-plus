import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { ScriptJobRunner } from '../dist/app/script-execution.js'
import { ScriptService } from '../dist/app/script-service.js'
import { systemChecks } from '../dist/app/doctor-checks-system.js'
import { SCRIPT_KILL_GRACE_MS } from '../dist/shared/constants.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const tmp = () => mkdtemp(join(tmpdir(), 'psp-ops-'))
const logger = { debug() {}, info() {}, warn() {}, error() {} }

test('script cancel: 无 close 事件时宽限期按 cancelled 收敛，不误判 timed_out', async () => {
  const clock = new FakeClock()
  const makeRunner = (signal) => {
    const handle = { pid: 4321, stdout: { on() {} }, stderr: { on() {} }, on() {}, kill: () => true }
    let kills = 0
    const runner = new ScriptJobRunner(
      {
        proc: {
          spawn: () => handle,
          killTree: () => {
            kills += 1
          },
        },
        files: { listDir: async () => [] },
        clock,
        logger,
        onSettled: () => {},
      },
      {
        baseJob: {
          jobId: 's_cancel',
          scriptId: 'decision-log',
          status: 'running',
          startedAt: clock.now(),
          exitCode: null,
          stdoutSummary: '',
          stderrSummary: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          truncated: false,
          timedOut: false,
          cancelled: false,
          correlationId: 'c1',
          timeoutMs: 1000,
          background: false,
        },
        build: { cmd: 'node', argv: [], envExtra: {} },
        cwd: '/ws',
        env: {},
        ...(signal ? { signal } : {}),
      },
    )
    return { runner, kills: () => kills }
  }

  // 显式 cancel 后进程树杀不掉也不发 close：超时计时已被清除，只由取消宽限计时收敛
  const a = makeRunner()
  a.runner.start()
  a.runner.cancel()
  a.runner.cancel()
  assert.equal(a.runner.isSettled(), false)
  clock.advance(1000)
  assert.equal(a.runner.isSettled(), false, '取消后的任务不应再被 timeout 判定')
  clock.advance(SCRIPT_KILL_GRACE_MS + 3000)
  const job = await a.runner.done
  assert.equal(job.status, 'cancelled')
  assert.equal(job.errorCode, 'PSTACK_SCRIPT_CANCELLED')
  assert.equal(job.cancelled, true)
  assert.equal(job.timedOut, false)
  assert.equal(a.kills(), 1)

  // start 前已 abort：仍按取消宽限收敛，且不会被后续超时计时覆盖
  const ctrl = new AbortController()
  ctrl.abort()
  const b = makeRunner(ctrl.signal)
  b.runner.start()
  assert.equal(b.runner.isSettled(), false)
  clock.advance(1000)
  assert.equal(b.runner.isSettled(), false)
  clock.advance(SCRIPT_KILL_GRACE_MS + 3000)
  const job2 = await b.runner.done
  assert.equal(job2.status, 'cancelled')
  assert.equal(job2.errorCode, 'PSTACK_SCRIPT_CANCELLED')
  assert.equal(job2.timedOut, false)
})

test('observability: metrics 写盘失败恢复 dirty 并在下次 flush 重试成功', async () => {
  const root = await tmp()
  try {
    const clock = new FakeClock()
    const files = new NodeFilePort()
    const paths = createPaths(root)
    const origWrite = files.writeTextAtomic.bind(files)
    let failedOnce = false
    files.writeTextAtomic = async (p, text) => {
      if (p === paths.metricsFile && !failedOnce) {
        failedOnce = true
        throw new Error('disk busy')
      }
      return origWrite(p, text)
    }
    const obs = new ObservabilityService({
      files,
      clock,
      paths,
      settings: () => normalizeSettings({}).settings,
      hostVersion: 'test',
    })
    await obs.init()
    assert.equal(failedOnce, true)
    await obs.flush()
    const text = await files.readText(paths.metricsFile)
    assert.match(text, /"schemaVersion":1/)
    await obs.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('model catalog: invalidate/force 期间迟到的旧快照与旧策略不得回填缓存', async () => {
  const clock = new FakeClock()
  const providerCalls = []
  const policyCalls = []
  const port = {
    available: () => true,
    policy: () => new Promise((resolve) => policyCalls.push(resolve)),
    providers: () => new Promise((resolve) => providerCalls.push(resolve)),
    models: async () => [],
    detail: async () => ({}),
  }
  const catalog = new ModelCatalogService(port, clock, logger)

  const oldSnapP = catalog.snapshot(false)
  await tick()
  assert.equal(providerCalls.length, 1)
  catalog.invalidate()
  const newSnapP = catalog.snapshot(false)
  await tick()
  assert.equal(providerCalls.length, 2, 'invalidate 后新的 snapshot 必须重新请求而不是复用旧在途 Promise')
  providerCalls[1]([])
  const newSnap = await newSnapP
  assert.equal(newSnap.providers.length, 0)
  providerCalls[0]([{ id: 'old', name: 'Old' }])
  await oldSnapP
  const cachedSnap = await catalog.snapshot(false)
  assert.equal(cachedSnap.providers.length, 0, '迟到的旧快照不得覆盖新缓存')

  const oldPolicyP = catalog.resolvePolicy(false)
  await tick()
  assert.equal(policyCalls.length, 1)
  catalog.invalidate()
  const newPolicyP = catalog.resolvePolicy(false)
  await tick()
  assert.equal(policyCalls.length, 2, 'invalidate 后 resolvePolicy 必须重新请求')
  policyCalls[1]({ defaultRoute: { provider: 'new', model: 'm-new' } })
  await newPolicyP
  policyCalls[0]({ defaultRoute: { provider: 'old', model: 'm-old' } })
  await oldPolicyP
  const cachedPolicy = await catalog.resolvePolicy(false)
  assert.equal(cachedPolicy.defaultRoute?.provider, 'new', '迟到的旧策略不得覆盖新缓存')
  assert.equal(policyCalls.length, 2)
})

test('workflow: 旧代际 detach 不误关新 attach 的 storageDomain 句柄', async () => {
  const root = await tmp()
  const clock = new FakeClock()
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const settings = () => normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings, hostVersion: 'test' })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  try {
    const table = { get: () => undefined, put: async () => {}, delete: async () => false }
    const makeDom = () => {
      const state = { closed: 0 }
      return {
        state,
        handle: {
          table,
          close: async () => {
            state.closed += 1
          },
        },
      }
    }
    const a = makeDom()
    const b = makeDom()
    workflow.attachSessionDomain(a.handle)
    workflow.attachSessionDomain(b.handle)
    await tick()
    assert.equal(a.state.closed, 1, 'attach 新句柄时应关闭旧句柄一次')
    assert.equal(workflow.storageStatus().backend, 'storageDomain')
    // 旧代际清理晚到：不得关闭当前新句柄
    await workflow.detachSessionDomain(a.handle)
    assert.equal(b.state.closed, 0)
    assert.equal(workflow.storageStatus().backend, 'storageDomain')
    assert.equal(a.state.closed, 1, '不得重复关闭旧句柄')
    // 当前代际正常清理：关闭且回退侧车
    await workflow.detachSessionDomain(b.handle)
    assert.equal(b.state.closed, 1)
    assert.equal(workflow.storageStatus().backend, 'file-fallback')
  } finally {
    await workflow.dispose()
    await obs.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('doctor storage 检查: 写入部分成功抛错时也清理探测临时文件', async () => {
  const root = await tmp()
  try {
    const files = new NodeFilePort()
    const paths = createPaths(root)
    const origWrite = files.writeTextAtomic.bind(files)
    files.writeTextAtomic = async (p, text) => {
      if (String(p).includes('.doctor-')) {
        await origWrite(p, text)
        throw new Error('partial write failure')
      }
      return origWrite(p, text)
    }
    const check = systemChecks.find((c) => c.id === 'storage')
    assert.ok(check)
    const outcome = await check.run({ files, paths })
    assert.equal(outcome.status, 'fail')
    const entries = await files.listDir(paths.base)
    assert.equal(entries.filter((e) => e.name.startsWith('.doctor-')).length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('script service: dispose 幂等且关闭后拒绝启动新脚本任务', async () => {
  const root = await tmp()
  try {
    const clock = new FakeClock()
    const files = new NodeFilePort()
    const paths = createPaths(root)
    const settings = () => normalizeSettings({}).settings
    const spawnCalls = []
    const service = new ScriptService({
      files,
      clock,
      paths,
      observability: { increment() {}, recordError() {} },
      logger,
      settings,
      proc: {
        spawn: (...args) => {
          spawnCalls.push(args)
          throw new Error('dispose 后不应再拉起子进程')
        },
        killTree: () => {},
      },
      baseEnv: () => ({}),
      pluginRoot: root,
    })
    await service.dispose()
    await service.dispose()
    const r = await service.run({ script: 'decision-log', cwd: root, args: { action: 'list' } })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'PSTACK_SCRIPT_DISABLED')
    assert.equal(spawnCalls.length, 0, '关闭后 run 必须在前置检查直接拒绝，不得触达 ProcessPort.spawn')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
