import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ScriptJobRunner } from '../dist/app/script-execution.js'
import { ScriptService } from '../dist/app/script-service.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { HostProcessPort } from '../dist/host/adapters/process.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { createPaths } from '../dist/app/paths.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { SCRIPT_OUTPUT_LIMIT_BYTES, SCRIPT_SUMMARY_BYTES } from '../dist/shared/constants.js'

const PLUGIN_ROOT = resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

function makeEmitter() {
  const listeners = new Map()
  return {
    on(ev, cb) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(cb) },
    emit(ev, ...args) { for (const cb of listeners.get(ev) ?? []) cb(...args) },
  }
}
class FakeProc {
  constructor() { this.spawns = []; this.kills = 0 }
  spawn(cmd, argv, opts) {
    const h = {
      pid: 4242, cmd, argv, opts, killed: 0,
      _out: makeEmitter(), _err: makeEmitter(), _ev: makeEmitter(),
      stdout: { on: (ev, cb) => { h._out.on(ev, cb) } },
      stderr: { on: (ev, cb) => { if (ev === 'data') h._err.on(ev, cb) } },
      on(ev, cb) { h._ev.on(ev, cb) },
      kill() {},
      out(s) { h._out.emit('data', typeof s === 'string' ? new TextEncoder().encode(s) : s) },
      err(s) { h._err.emit('data', new TextEncoder().encode(s)) },
      close(code = 0, signal = null) { h._ev.emit('close', code, signal) },
      fail(err) { h._ev.emit('error', err) },
    }
    this.spawns.push(h)
    return h
  }
  killTree(proc) {
    this.kills += 1
    proc.killed += 1
    queueMicrotask(() => proc.close(null, 'SIGKILL'))
  }
}
const baseClock = () => new FakeClock()
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const waitTick = () => new Promise((r) => setImmediate(r))

function runnerFixture(over = {}) {
  const clock = over.clock ?? baseClock()
  const proc = over.proc ?? new FakeProc()
  let settledCalls = 0
  const runner = new ScriptJobRunner(
    { proc, files: over.files ?? { listDir: async () => [] }, clock, logger, onSettled: () => { settledCalls += 1 } },
    {
      baseJob: {
        jobId: 's_test', scriptId: 'decision-log', status: 'running', startedAt: clock.now(), exitCode: null,
        stdoutSummary: '', stderrSummary: '', stdoutBytes: 0, stderrBytes: 0, truncated: false, timedOut: false, cancelled: false,
        correlationId: 'c1', timeoutMs: 1000, background: false,
      },
      build: { cmd: 'node', argv: ['script.js'], envExtra: {} },
      cwd: '/ws', env: { PATH: '/usr/bin' }, ...over.params,
    },
  )
  return { runner, proc, clock, settled: () => settledCalls }
}

test('ScriptJobRunner: success captures redacted summaries and single settle', async () => {
  const f = runnerFixture()
  f.runner.start()
  assert.equal(f.proc.spawns[0].opts.cwd, '/ws')
  f.proc.spawns[0].out('hello token=sk-abcdef1234567890')
  f.proc.spawns[0].err('warn')
  f.proc.spawns[0].close(0)
  const job = await f.runner.done
  assert.equal(job.status, 'succeeded')
  assert.equal(job.exitCode, 0)
  assert.equal(job.stdoutBytes > 0, true)
  assert.ok(!job.stdoutSummary.includes('sk-abcdef1234567890'))
  assert.equal(f.settled(), 1)
  f.proc.spawns[0].close(1)
  await waitTick()
  assert.equal(f.settled(), 1)
  assert.equal(f.runner.isSettled(), true)
})

test('ScriptJobRunner: non-zero exit failed; ENOENT runtime missing; spawn throw failed', async () => {
  const f1 = runnerFixture(); f1.runner.start(); f1.proc.spawns[0].err('boom'); f1.proc.spawns[0].close(2)
  const j1 = await f1.runner.done
  assert.equal(j1.status, 'failed'); assert.equal(j1.errorCode, 'PSTACK_SCRIPT_FAILED'); assert.equal(j1.exitCode, 2)

  const f2 = runnerFixture(); f2.runner.start()
  const e = Object.assign(new Error('not found'), { code: 'ENOENT' })
  f2.proc.spawns[0].fail(e)
  const j2 = await f2.runner.done
  assert.equal(j2.status, 'failed'); assert.equal(j2.errorCode, 'PSTACK_SCRIPT_RUNTIME_MISSING')

  const boom = { spawn() { throw new Error('spawn failed') }, killTree() {} }
  const f3 = runnerFixture({ proc: boom })
  f3.runner.start()
  const j3 = await f3.runner.done
  assert.equal(j3.status, 'failed'); assert.equal(j3.errorCode, 'PSTACK_SCRIPT_FAILED')
  assert.equal(f3.settled(), 1)
})

test('ScriptJobRunner: timeout kills tree and marks timed_out', async () => {
  const clock = baseClock(); const f = runnerFixture({ clock })
  f.runner.start()
  assert.equal(typeof f.runner.snapshot().jobId, 'string')
  clock.advance(1000)
  const job = await f.runner.done
  assert.equal(job.status, 'timed_out')
  assert.equal(job.errorCode, 'PSTACK_SCRIPT_TIMEOUT')
  assert.equal(job.timedOut, true)
  assert.equal(f.proc.kills, 1)
  clock.advance(10_000)
  assert.equal(f.settled(), 1)
})

test('ScriptJobRunner: cancel via AbortSignal and cancel() are idempotent', async () => {
  const ctrl = new AbortController()
  const f = runnerFixture({ params: { signal: ctrl.signal } })
  f.runner.start()
  ctrl.abort()
  const job = await f.runner.done
  assert.equal(job.status, 'cancelled'); assert.equal(job.errorCode, 'PSTACK_SCRIPT_CANCELLED'); assert.equal(job.cancelled, true)
  f.runner.cancel()
  assert.equal(f.proc.kills, 1)

  const clock = baseClock(); const f2 = runnerFixture({ clock, params: { signal: ctrl.signal } })
  // 已中止的 signal 在 start 时立即取消
  f2.runner.start()
  const j2 = await f2.runner.done
  assert.equal(j2.status, 'cancelled')
  assert.ok(j2.durationMs >= 0)
})

test('ScriptJobRunner: output limit truncates storage and marks limit_exceeded', async () => {
  const clock = baseClock(); const f = runnerFixture({ clock })
  f.runner.start()
  const big = new Uint8Array(SCRIPT_OUTPUT_LIMIT_BYTES + 1024).fill(65)
  f.proc.spawns[0].out(big)
  const job = await f.runner.done
  assert.equal(job.status, 'limit_exceeded')
  assert.equal(job.errorCode, 'PSTACK_SCRIPT_OUTPUT_LIMIT')
  assert.equal(job.truncated, true)
  assert.equal(job.stdoutBytes, SCRIPT_OUTPUT_LIMIT_BYTES + 1024)
  assert.equal(Buffer.byteLength(job.stdoutSummary, 'utf8') <= SCRIPT_SUMMARY_BYTES, true)
  assert.equal(f.proc.kills, 1)
})

test('ScriptJobRunner: artifacts listed from scratch subdir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'psp-art-'))
  try {
    await writeFile(join(dir, 'graph.svg'), '<svg/>', 'utf8')
    const files = new NodeFilePort()
    const f = runnerFixture({ files, params: { scratchSubdir: dir } })
    f.runner.start(); f.proc.spawns[0].close(0)
    const job = await f.runner.done
    assert.equal(job.status, 'succeeded')
    assert.deepEqual(job.artifacts, [{ name: 'graph.svg', bytes: 6 }])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('ScriptService: real decision-log execution writes escaped TSV to scratch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psp-script-'))
  const ws = await mkdtemp(join(tmpdir(), 'psp-ws-'))
  try {
    const files = new NodeFilePort()
    const paths = createPaths(root)
    const settings = () => normalizeSettings({}).settings
    const obs = new ObservabilityService({ files, clock: new FakeClock(), paths, settings })
    await obs.init()
    const svc = new ScriptService({
      files, clock: new FakeClock(), paths, observability: obs, logger: obs,
      settings, proc: new HostProcessPort(), baseEnv: () => process.env,
      pluginRoot: PLUGIN_ROOT, nodeBin: process.execPath,
    })
    const r = await svc.run({
      script: 'decision-log', cwd: ws, sessionId: 'sess_script',
      args: { phase: 'research', decision: '=HYPERLINK("http://evil")', why: 'tab\there\nnewline', evidence: 'src/a.ts:1', result: 'ok' },
    })
    assert.equal(r.ok, true, r.ok ? '' : `${r.code}: ${r.message}`)
    assert.equal(r.value.pending, undefined)
    assert.equal(r.value.job.status, 'succeeded')
    assert.equal(r.value.job.exitCode, 0)
    const scratchDay = await files.listDir(paths.scratchDir)
    assert.equal(scratchDay.length, 1)
    const sessDir = (await files.listDir(join(paths.scratchDir, scratchDay[0].name)))[0]
    const tsv = await readFile(join(paths.scratchDir, scratchDay[0].name, sessDir.name, 'decisions.tsv'), 'utf8')
    const lines = tsv.trim().split('\n')
    assert.equal(lines[0], 'timestamp\tphase\tdecision\twhy\tevidence\tresult')
    assert.equal(lines.length, 2)
    const cols = lines[1].split('\t')
    assert.equal(cols.length, 6)
    assert.ok(cols[2].startsWith("'="), `formula must be escaped, got ${cols[2]}`)
    assert.ok(cols[3].includes('tab here newline'))
    // 未知脚本与参数拒绝
    assert.equal((await svc.run({ script: 'rm-rf', cwd: ws, args: {} })).ok, false)
    const badArgs = await svc.run({ script: 'decision-log', cwd: ws, args: { phase: 'x' } })
    assert.equal(badArgs.ok, false)
    assert.equal(badArgs.code, 'PSTACK_SCRIPT_ARG_INVALID')
    const traversal = await svc.run({ script: 'decision-log', cwd: ws, args: { file: '../evil.tsv', phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(traversal.code, 'PSTACK_SCRIPT_ARG_INVALID')
    const absTraversal = await svc.run({ script: 'decision-log', cwd: ws, args: { file: '/etc/passwd', phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(absTraversal.code, 'PSTACK_SCRIPT_ARG_INVALID')
    await svc.dispose()
    await obs.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})

test('ScriptService: concurrency limit 2, busy rejection, cancel releases, disabled/allow, cwd roots & scratch prune', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psp-script2-'))
  const ws = await mkdtemp(join(tmpdir(), 'psp-ws2-'))
  try {
    const files = new NodeFilePort()
    const paths = createPaths(root)
    const clock = new FakeClock()
    let raw = {}
    const settings = () => normalizeSettings(raw).settings
    const obs = new ObservabilityService({ files, clock, paths, settings })
    await obs.init()
    const proc = new FakeProc()
    const svc = new ScriptService({
      files, clock, paths, observability: obs, logger: obs, settings, proc,
      baseEnv: () => ({ PATH: '/usr/bin', GH_TOKEN: 'secret-token', SECRET_KEY: 'nope' }),
      pluginRoot: PLUGIN_ROOT, nodeBin: 'node', shPath: () => undefined,
    })
    const j1 = await svc.run({ script: 'decision-log', cwd: ws, background: true, args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    const j2 = await svc.run({ script: 'decision-log', cwd: ws, background: true, args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(j1.ok, true); assert.equal(j2.ok, true)
    assert.equal(proc.spawns.length, 2)
    const env = proc.spawns[0].opts.env
    assert.equal(env.GH_TOKEN, 'secret-token')
    assert.equal('SECRET_KEY' in env, false)
    const j3 = await svc.run({ script: 'decision-log', cwd: ws, background: true, args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(j3.ok, false); assert.equal(j3.code, 'PSTACK_SCRIPT_BUSY')
    // 取消一个任务释放并发名额
    const cancel = await svc.cancel(j1.value.job.jobId)
    assert.equal(cancel.ok, true)
    await waitTick(); await waitTick()
    const j4 = await svc.run({ script: 'decision-log', cwd: ws, background: true, args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(j4.ok, true)
    await svc.dispose()
    const fin = svc.getJob(j1.value.job.jobId)
    assert.equal(fin.status, 'cancelled')

    // 禁用的脚本 & allow 白名单
    raw = { scripts: { enabled: false } }
    assert.equal((await svc.run({ script: 'decision-log', cwd: ws, args: {} })).code, 'PSTACK_SCRIPT_DISABLED')
    raw = { scripts: { allow: ['watch-pr'] } }
    assert.equal((await svc.run({ script: 'decision-log', cwd: ws, args: {} })).code, 'PSTACK_SCRIPT_DISABLED')
    raw = { scripts: { cwdRoots: ['/definitely/not/here'] } }
    const denied = await svc.run({ script: 'decision-log', cwd: ws, args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' } })
    assert.equal(denied.code, 'PSTACK_SCRIPT_CWD_DENIED')
    raw = {}

    // scratch 7 天清理
    const oldDir = join(paths.scratchDir, '20200101')
    const newDir = join(paths.scratchDir, '20261228')
    await mkdir(oldDir, { recursive: true }); await mkdir(newDir, { recursive: true })
    const old = new Date('2020-01-01T00:00:00Z'); await utimes(oldDir, old, old)
    const removed = await svc.pruneScratch(Date.now())
    assert.ok(removed >= 1)
    assert.equal((await files.stat(oldDir)), null)
    assert.ok(await files.stat(newDir))
    await obs.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})