import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { DelegationService } from '../dist/app/delegation-service.js'
import { ScriptService } from '../dist/app/script-service.js'
import { createPaths } from '../dist/app/paths.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { buildScriptInvocation } from '../dist/domain/script/registry.js'
import { PLUGIN_ROOT, FakeProc, waitTick } from './helpers/script-fixtures.mjs'

const routePick = () => {
  const picked = { kind: 'route', provider: 'anthropic', model: 'claude-a', effort: 'high', baseEffort: 'xhigh', vendor: 'anthropic' }
  return {
    ok: true,
    value: {
      role: 'bug-fix',
      def: { key: 'bug-fix', id: 'bug-fix', panel: false },
      picked,
      pickedIndex: 0,
      effectiveSummary: 'anthropic/claude-a @high',
      configuredText: 'anthropic/claude-a @xhigh',
      resolution: {
        role: 'bug-fix',
        configured: true,
        requested: null,
        effective: [picked],
        via: 'file',
        degraded: false,
        problems: [],
        budget: 'large',
      },
    },
  }
}

function makeDelegationCtx(opts = {}) {
  const clock = opts.clock ?? new FakeClock()
  const counters = {}
  const errors = []
  const obs = {
    increment: (k, n = 1) => {
      counters[k] = (counters[k] ?? 0) + n
    },
    recordError: (code, corr, msg, ctx) => errors.push({ code, corr, msg, ctx }),
    audit() {},
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const workflow = { recordError() {} }
  const roles = { resolve: opts.resolve ?? (async () => routePick()) }
  const calls = { start: [], interrupt: [] }
  const nextHandle =
    opts.nextHandle ??
    (async () => ({
      childId: 'child-1',
      runId: 'run-1',
      result: Promise.resolve({ ok: true, output: 'done', summary: 'ok', stopReason: 'completed' }),
    }))
  const subagents = {
    available: () => true,
    capacityOf: () => undefined,
    start: async (req) => {
      calls.start.push(req)
      return nextHandle(req)
    },
    interrupt: async (id, parent) => {
      calls.interrupt.push({ id, parent })
      return true
    },
  }
  const svc = new DelegationService({
    subagents,
    roles,
    workflow,
    observability: obs,
    clock,
    logger,
    settings: () => normalizeSettings({}).settings,
  })
  return { svc, clock, counters, errors, calls }
}

test('delegation: 角色解析异步等待期间取消会被闸门捕获，不再启动子代理', async () => {
  const ac = new AbortController()
  const c = makeDelegationCtx({
    resolve: async () => {
      ac.abort()
      return routePick()
    },
  })
  const res = await c.svc.delegate({
    parentAgent: { id: 'parent' },
    parentSessionId: 'sess_1',
    role: 'bug-fix',
    prompt: 'fix it',
    signal: ac.signal,
  })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'PSTACK_DELEGATE_CANCELLED')
  assert.equal(c.calls.start.length, 0)
  assert.equal(c.svc.list('sess_1').active.length, 0)
  await c.svc.dispose()
})

test('delegation: 宿主句柄缺少 childId 时超时仍强制收敛（仅不调用 interrupt）', async () => {
  const clock = new FakeClock()
  const c = makeDelegationCtx({
    clock,
    nextHandle: async () => ({ runId: 'run-no-child', result: new Promise(() => {}) }),
  })
  const pending = c.svc.delegate({
    parentAgent: { id: 'parent' },
    parentSessionId: 'sess_t',
    role: 'bug-fix',
    prompt: 'fix it',
    timeoutMs: 5000,
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(c.calls.start.length, 1)
  clock.advance(5000)
  const res = await pending
  assert.equal(res.ok, false)
  assert.equal(res.code, 'PSTACK_DELEGATE_TIMEOUT')
  assert.equal(c.calls.interrupt.length, 0)
  assert.ok(c.errors.some((e) => e.code === 'PSTACK_DELEGATE_TIMEOUT'))
  await c.svc.dispose()
  assert.equal(clock.pending(), 0)
})

test('script registry: watch-pr 轮询参数生效（status_only=false + interval_sec），默认仍为单次', () => {
  const ctx = { nodeBin: 'node', pluginRoot: '/plugin', cwd: '/ws', scratchDir: '/scratch', jobId: 'job-1' }
  const poll = buildScriptInvocation('watch-pr', { status_only: false, interval_sec: 10, pr: 7 }, ctx)
  assert.equal(poll.ok, true)
  assert.ok(!poll.value.argv.includes('--status-only'))
  assert.ok(poll.value.argv.includes('--interval') && poll.value.argv.includes('10'))
  assert.ok(poll.value.argv.includes('--pr') && poll.value.argv.includes('7'))
  const defaultOneShot = buildScriptInvocation('watch-pr', { pr: 7 }, ctx)
  assert.equal(defaultOneShot.ok, true)
  assert.ok(defaultOneShot.value.argv.includes('--status-only'))
  assert.equal(buildScriptInvocation('watch-pr', { interval_sec: 10 }, ctx).ok, false, 'interval_sec 仅在轮询模式生效')
  assert.equal(buildScriptInvocation('watch-pr', { status_only: true, interval_sec: 10 }, ctx).ok, false)
  assert.equal(buildScriptInvocation('watch-pr', { status_only: false, interval_sec: 2 }, ctx).ok, false)
})

test('script service: 轮询模式必须 background=true；前台拒绝且不占并发/不派生进程；后台轮询不传 --status-only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psp-hs-'))
  const ws = await mkdtemp(join(tmpdir(), 'psp-hw-'))
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const clock = new FakeClock()
  const settings = () => normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings })
  await obs.init()
  const proc = new FakeProc()
  const svc = new ScriptService({
    files,
    clock,
    paths,
    observability: obs,
    logger: obs,
    settings,
    proc,
    baseEnv: () => ({ PATH: process.env.PATH ?? '' }),
    pluginRoot: PLUGIN_ROOT,
    nodeBin: 'node',
    hasBinary: () => true,
    shPath: () => '/bin/sh',
  })
  try {
    const rejected = await svc.run({ script: 'watch-pr', cwd: ws, args: { status_only: false, interval_sec: 10 } })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'PSTACK_SCRIPT_ARG_INVALID')
    assert.equal(proc.spawns.length, 0)
    const bg = await svc.run({ script: 'watch-pr', cwd: ws, background: true, args: { status_only: false, interval_sec: 10, pr: 12 } })
    assert.equal(bg.ok, true, bg.ok ? '' : `${bg.code}: ${bg.message}`)
    assert.equal(bg.value.pending, true)
    assert.equal(proc.spawns.length, 1)
    const argv = proc.spawns[0].argv
    assert.ok(argv.includes('--interval') && argv.includes('10'))
    assert.ok(!argv.includes('--status-only'))
    await svc.cancel(bg.value.job.jobId)
    await waitTick()
    await waitTick()
  } finally {
    await svc.dispose()
    await obs.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('script runner: 进程句柄无 pid 仍按 timeoutMs 超时收敛；scratch 清理跳过进位非法日期', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psp-hs2-'))
  const ws = await mkdtemp(join(tmpdir(), 'psp-hw2-'))
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const clock = new FakeClock()
  const settings = () => normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings })
  await obs.init()
  const proc = new FakeProc()
  const origSpawn = proc.spawn.bind(proc)
  proc.spawn = (cmd, argv, opts) => {
    const h = origSpawn(cmd, argv, opts)
    h.pid = undefined
    return h
  }
  const svc = new ScriptService({
    files,
    clock,
    paths,
    observability: obs,
    logger: obs,
    settings,
    proc,
    baseEnv: () => ({ PATH: process.env.PATH ?? '' }),
    pluginRoot: PLUGIN_ROOT,
    nodeBin: 'node',
  })
  try {
    const pending = svc.run({
      script: 'decision-log',
      cwd: ws,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
      timeoutMs: 1000,
    })
    // 等待真实文件系统守卫完成并派生（不依赖固定 tick 数）
    let waited = 0
    while (proc.spawns.length === 0 && waited < 40) {
      await new Promise((r) => setTimeout(r, 5))
      waited++
    }
    assert.equal(proc.spawns.length, 1)
    clock.advance(1000)
    await waitTick()
    await waitTick()
    const res = await pending
    assert.equal(res.ok, false)
    assert.equal(res.code, 'PSTACK_SCRIPT_TIMEOUT')
    assert.equal(proc.kills, 1)

    const oldDir = join(paths.scratchDir, '20200101')
    const invalidDir = join(paths.scratchDir, '20201399')
    await mkdir(oldDir, { recursive: true })
    await mkdir(invalidDir, { recursive: true })
    const removed = await svc.pruneScratch(new Date('2026-12-30T00:00:00Z').getTime())
    assert.ok(removed >= 1)
    assert.equal(await files.stat(oldDir), null)
    assert.ok(await files.stat(invalidDir), 'Date.UTC 进位得到的“旧目录”不应被误删')
  } finally {
    await svc.dispose()
    await obs.dispose()
    await rm(root, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})
