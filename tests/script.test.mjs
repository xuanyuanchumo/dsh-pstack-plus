import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScriptJobRunner } from '../dist/app/script-execution.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { SCRIPT_OUTPUT_LIMIT_BYTES, SCRIPT_SUMMARY_BYTES } from '../dist/shared/constants.js'
import { FakeProc, baseClock, logger, waitTick } from './helpers/script-fixtures.mjs'

function runnerFixture(over = {}) {
  const clock = over.clock ?? baseClock()
  const proc = over.proc ?? new FakeProc()
  let settledCalls = 0
  const runner = new ScriptJobRunner(
    {
      proc,
      files: over.files ?? { listDir: async () => [] },
      clock,
      logger,
      onSettled: () => {
        settledCalls += 1
      },
    },
    {
      baseJob: {
        jobId: 's_test',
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
      build: { cmd: 'node', argv: ['script.js'], envExtra: {} },
      cwd: '/ws',
      env: { PATH: '/usr/bin' },
      ...over.params,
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
  const f1 = runnerFixture()
  f1.runner.start()
  f1.proc.spawns[0].err('boom')
  f1.proc.spawns[0].close(2)
  const j1 = await f1.runner.done
  assert.equal(j1.status, 'failed')
  assert.equal(j1.errorCode, 'PSTACK_SCRIPT_FAILED')
  assert.equal(j1.exitCode, 2)

  const f2 = runnerFixture()
  f2.runner.start()
  const e = Object.assign(new Error('not found'), { code: 'ENOENT' })
  f2.proc.spawns[0].fail(e)
  const j2 = await f2.runner.done
  assert.equal(j2.status, 'failed')
  assert.equal(j2.errorCode, 'PSTACK_SCRIPT_RUNTIME_MISSING')

  const boom = {
    spawn() {
      throw new Error('spawn failed')
    },
    killTree() {},
  }
  const f3 = runnerFixture({ proc: boom })
  f3.runner.start()
  const j3 = await f3.runner.done
  assert.equal(j3.status, 'failed')
  assert.equal(j3.errorCode, 'PSTACK_SCRIPT_FAILED')
  assert.equal(f3.settled(), 1)
})

test('ScriptJobRunner: timeout kills tree and marks timed_out', async () => {
  const clock = baseClock()
  const f = runnerFixture({ clock })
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
  assert.equal(job.status, 'cancelled')
  assert.equal(job.errorCode, 'PSTACK_SCRIPT_CANCELLED')
  assert.equal(job.cancelled, true)
  f.runner.cancel()
  assert.equal(f.proc.kills, 1)

  const clock = baseClock()
  const f2 = runnerFixture({ clock, params: { signal: ctrl.signal } })
  // 已中止的 signal 在 start 时立即取消
  f2.runner.start()
  const j2 = await f2.runner.done
  assert.equal(j2.status, 'cancelled')
  assert.ok(j2.durationMs >= 0)
})

test('ScriptJobRunner: output limit truncates storage and marks limit_exceeded', async () => {
  const clock = baseClock()
  const f = runnerFixture({ clock })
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
    f.runner.start()
    f.proc.spawns[0].close(0)
    const job = await f.runner.done
    assert.equal(job.status, 'succeeded')
    assert.deepEqual(job.artifacts, [{ name: 'graph.svg', bytes: 6 }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
