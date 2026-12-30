import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { ModelCatalogService } from '../dist/app/model-catalog.js'
import { RoleService } from '../dist/app/role-service.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { shutdownRuntime } from '../dist/host/lifecycle.js'
import { revisionOf } from '../dist/shared/util.js'

async function tmp(prefix = 'psp-hard-') {
  return mkdtemp(join(tmpdir(), prefix))
}

function makeStack(root) {
  const clock = new FakeClock()
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const settings = () => normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings, hostVersion: 'test' })
  const port = {
    available: () => true,
    policy: async () => ({ defaultRoute: { provider: 'anthropic', model: 'claude-a' } }),
    providers: async () => [{ id: 'anthropic', name: 'Anthropic' }],
    models: async () => [{ id: 'claude-a', vendor: 'anthropic' }],
    detail: async () => ({ efforts: ['low', 'high'], vendor: 'anthropic' }),
  }
  const catalog = new ModelCatalogService(port, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  return { clock, files, paths, settings, obs, catalog, roles, workflow }
}

test('config integrity: v1 读路径同步迁移落盘，返回与磁盘一致的 revision，首次保存不假冲突', async () => {
  const t = await tmp()
  const s = makeStack(t)
  try {
    await s.obs.init()
    const v1 = {
      schemaVersion: 1,
      budget: 'medium',
      roles: { 'bug-fix': 'inherit-parent' },
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await writeFile(s.paths.models, JSON.stringify(v1, null, 2) + '\n', 'utf8')
    s.roles.invalidateCacheForTest()
    const loaded = await s.roles.load()
    assert.equal(loaded.doc.schemaVersion, 2)
    assert.equal(loaded.migratedFrom, 1)
    const disk = JSON.parse(await readFile(s.paths.models, 'utf8'))
    assert.equal(disk.schemaVersion, 2)
    assert.equal(disk.updatedBy, 'migration')
    assert.equal(disk.budget, 'medium')
    assert.equal(loaded.revision, revisionOf(disk), '读返回的 revision 必须与已落盘文档一致')
    const stat = await s.files.stat(s.paths.models)
    assert.equal(loaded.fileStat?.mtimeMs, stat?.mtimeMs)
    assert.equal(loaded.fileStat?.size, stat?.size)
    const save = await s.roles.mutate({ action: 'set_budget', budget: 'small' }, { actor: 'ui', expectedRevision: loaded.revision })
    assert.equal(save.ok, true, save.ok ? '' : `${save.code}: ${save.message}`)
    assert.equal(save.value.doc.budget, 'small')
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('config integrity: 变更事务直接面对 v1 文件时迁移与本次变更原子合并，不被后台旧快照覆盖；backupAvailable 真实', async () => {
  const t = await tmp()
  const s = makeStack(t)
  try {
    await s.obs.init()
    const fresh = await s.roles.load()
    assert.equal(fresh.backupAvailable, false, '从未写盘时不应谎报有备份')
    const v1 = { schemaVersion: 1, budget: 'medium', roles: { 'bug-fix': 'inherit-parent' } }
    await writeFile(s.paths.models, JSON.stringify(v1, null, 2) + '\n', 'utf8')
    s.roles.invalidateCacheForTest()
    const mutated = await s.roles.mutate({ action: 'set_budget', budget: 'small' }, { actor: 'ui' })
    assert.equal(mutated.ok, true)
    await new Promise((r) => setTimeout(r, 40))
    const disk = JSON.parse(await readFile(s.paths.models, 'utf8'))
    assert.equal(disk.schemaVersion, 2)
    assert.equal(disk.budget, 'small', '本次变更不得被后台迁移的旧快照覆盖')
    assert.equal(disk.roles['bug-fix'].entries[0], 'inherit-parent')
    assert.equal(disk.updatedBy, 'ui')
    const afterMutate = await s.roles.load()
    assert.equal(afterMutate.backupAvailable, true, '第二次成功写盘后 models.json.bak 才真实存在')
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('model catalog: detail 负缓存 + 在途去重 + TTL/invalidate 语义', async () => {
  const clock = new FakeClock()
  const calls = { m1: 0, bad: 0, slow: 0 }
  let releaseSlow
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve
  })
  const port = {
    available: () => true,
    policy: async () => ({}),
    providers: async () => [{ id: 'p', name: 'P' }],
    models: async () => [{ id: 'm1' }, { id: 'bad' }, { id: 'slow' }],
    detail: async (_provider, model) => {
      if (model === 'm1') {
        calls.m1++
        throw new Error('model not found')
      }
      if (model === 'bad') {
        calls.bad++
        throw new Error('gateway boom')
      }
      calls.slow++
      return slowGate
    },
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const catalog = new ModelCatalogService(port, clock, logger)
  const p1 = catalog.resolveDetail('p', 'slow')
  const p2 = catalog.resolveDetail('p', 'slow')
  const p3 = catalog.snapshot(true)
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.slow, 1, '并发 detail 请求必须共享在途 Promise')
  releaseSlow({ efforts: ['low', 'low', 'high'], defaultEffort: 'low' })
  const [r1, r2, snap] = await Promise.all([p1, p2, p3])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.deepEqual(r1.detail.efforts, ['low', 'high'])
  assert.equal(calls.m1, 1)
  assert.equal(calls.bad, 1)
  const slow = snap.providers[0].models.find((m) => m.id === 'slow')
  assert.equal(slow.effortsKnown, true)

  const missNotFound = await catalog.resolveDetail('p', 'm1')
  assert.equal(missNotFound.ok, false)
  assert.equal(missNotFound.reason, 'NOT_FOUND')
  assert.equal(calls.m1, 1, 'NOT_FOUND 负缓存期内不再重复请求')
  const missUnavailable = await catalog.resolveDetail('p', 'bad')
  assert.equal(missUnavailable.ok, false)
  assert.equal(missUnavailable.reason, 'UNAVAILABLE')
  assert.equal(calls.bad, 1, 'UNAVAILABLE 负缓存期内不再重复请求')
  await catalog.snapshot(true)
  assert.equal(calls.m1, 1)
  assert.equal(calls.bad, 1)
  assert.equal(calls.slow, 1)

  clock.advance(10_001)
  await catalog.resolveDetail('p', 'bad')
  assert.equal(calls.bad, 2, 'UNAVAILABLE 负缓存 10s 后允许重试')
  await catalog.resolveDetail('p', 'm1')
  assert.equal(calls.m1, 1, 'NOT_FOUND 负缓存 30s 内继续命中')
  clock.advance(20_000)
  await catalog.resolveDetail('p', 'm1')
  assert.equal(calls.m1, 2, 'NOT_FOUND 负缓存 30s 后允许重试')
  catalog.invalidate()
  await catalog.resolveDetail('p', 'm1')
  assert.equal(calls.m1, 3, 'invalidate 清空负缓存')
})

test('workflow: recordError 触发合并落盘，重建后 recentErrors 计数保留', async () => {
  const t = await tmp()
  const s = makeStack(t)
  try {
    await s.obs.init()
    const on = await s.workflow.setMode('sess_err', 'on')
    assert.equal(on.ok, true)
    s.workflow.recordError('sess_err', 'PSTACK_DELEGATE_TIMEOUT', 'corr_audit1')
    await new Promise((r) => setTimeout(r, 40))
    s.workflow.resetMemoryForTest()
    const st = await s.workflow.status('sess_err')
    assert.equal(st.state.recentErrors, 1)
  } finally {
    await rm(t, { recursive: true, force: true })
  }
})

test('lifecycle: shutdownRuntime 顺序收敛、异常隔离并等待日志关闭', async () => {
  const events = []
  const logger = {
    info: (message) => events.push(`log:${message}`),
    dispose: async () => {
      events.push('dispose:start')
      await new Promise((r) => setTimeout(r, 5))
      events.push('dispose:end')
    },
  }
  const disposers = [
    () => events.push('d1'),
    () => {
      events.push('d2')
      throw new Error('d2 failed')
    },
    () => events.push('d3'),
  ]
  const components = [
    {
      dispose: async () => {
        events.push('c1:start')
        await new Promise((r) => setTimeout(r, 2))
        events.push('c1:end')
      },
    },
    {
      dispose: () => {
        events.push('c2')
        throw new Error('c2 failed')
      },
    },
  ]
  await shutdownRuntime({ logger, disposers, components })
  assert.equal(disposers.length, 0)
  assert.deepEqual(events, ['d1', 'd2', 'd3', 'c1:start', 'c2', 'c1:end', 'log:plugin.disposed', 'dispose:start', 'dispose:end'])
  // 无 logger / dispose 抛错也必须正常收敛
  await shutdownRuntime({ disposers: [], components: [] })
  await shutdownRuntime({
    logger: {
      info: () => {},
      dispose: () => Promise.reject(new Error('flush failed')),
    },
    disposers: [],
    components: [],
  })
})
