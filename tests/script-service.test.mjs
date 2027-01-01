import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, mkdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScriptService } from '../dist/app/script-service.js'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { HostProcessPort } from '../dist/host/adapters/process.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { createPaths } from '../dist/app/paths.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { PLUGIN_ROOT, FakeProc, waitTick } from './helpers/script-fixtures.mjs'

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
      files,
      clock: new FakeClock(),
      paths,
      observability: obs,
      logger: obs,
      settings,
      proc: new HostProcessPort(),
      baseEnv: () => process.env,
      pluginRoot: PLUGIN_ROOT,
      nodeBin: process.execPath,
    })
    const r = await svc.run({
      script: 'decision-log',
      cwd: ws,
      sessionId: 'sess_script',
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
    const traversal = await svc.run({
      script: 'decision-log',
      cwd: ws,
      args: { file: '../evil.tsv', phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    assert.equal(traversal.code, 'PSTACK_SCRIPT_ARG_INVALID')
    const absTraversal = await svc.run({
      script: 'decision-log',
      cwd: ws,
      args: { file: '/etc/passwd', phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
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
      files,
      clock,
      paths,
      observability: obs,
      logger: obs,
      settings,
      proc,
      baseEnv: () => ({ PATH: '/usr/bin', GH_TOKEN: 'secret-token', SECRET_KEY: 'nope' }),
      pluginRoot: PLUGIN_ROOT,
      nodeBin: 'node',
      shPath: () => undefined,
    })
    const j1 = await svc.run({
      script: 'decision-log',
      cwd: ws,
      background: true,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    const j2 = await svc.run({
      script: 'decision-log',
      cwd: ws,
      background: true,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    assert.equal(j1.ok, true)
    assert.equal(j2.ok, true)
    assert.equal(proc.spawns.length, 2)
    const env = proc.spawns[0].opts.env
    assert.equal(env.GH_TOKEN, 'secret-token')
    assert.equal('SECRET_KEY' in env, false)
    const j3 = await svc.run({
      script: 'decision-log',
      cwd: ws,
      background: true,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    assert.equal(j3.ok, false)
    assert.equal(j3.code, 'PSTACK_SCRIPT_BUSY')
    // 取消一个任务释放并发名额
    const cancel = await svc.cancel(j1.value.job.jobId)
    assert.equal(cancel.ok, true)
    await waitTick()
    await waitTick()
    const j4 = await svc.run({
      script: 'decision-log',
      cwd: ws,
      background: true,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    assert.equal(j4.ok, true)
    // 释放剩余并发名额（j1 已取消，j2/j4 仍在运行）
    assert.equal((await svc.cancel(j2.value.job.jobId)).ok, true)
    assert.equal((await svc.cancel(j4.value.job.jobId)).ok, true)
    await waitTick()
    await waitTick()

    // 禁用的脚本 & allow 白名单
    raw = { scripts: { enabled: false } }
    assert.equal((await svc.run({ script: 'decision-log', cwd: ws, args: {} })).code, 'PSTACK_SCRIPT_DISABLED')
    raw = { scripts: { allow: ['watch-pr'] } }
    assert.equal((await svc.run({ script: 'decision-log', cwd: ws, args: {} })).code, 'PSTACK_SCRIPT_DISABLED')
    raw = { scripts: { cwdRoots: ['/definitely/not/here'] } }
    const denied = await svc.run({
      script: 'decision-log',
      cwd: ws,
      args: { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' },
    })
    assert.equal(denied.code, 'PSTACK_SCRIPT_CWD_DENIED')
    raw = {}

    // dispose 收口在途任务（幂等），之后不再接受新任务
    await svc.dispose()
    await svc.dispose()
    const fin = svc.getJob(j1.value.job.jobId)
    assert.equal(fin.status, 'cancelled')

    // scratch 7 天清理
    const oldDir = join(paths.scratchDir, '20200101')
    const newDir = join(paths.scratchDir, '20261228')
    await mkdir(oldDir, { recursive: true })
    await mkdir(newDir, { recursive: true })
    const old = new Date('2020-01-01T00:00:00Z')
    await utimes(oldDir, old, old)
    const removed = await svc.pruneScratch(Date.now())
    assert.ok(removed >= 1)
    assert.equal(await files.stat(oldDir), null)
    assert.ok(await files.stat(newDir))
    await obs.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(ws, { recursive: true, force: true })
  }
})
