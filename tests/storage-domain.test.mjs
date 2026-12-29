import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFilePort } from '../dist/host/adapters/node-files.js'
import { FakeClock } from '../dist/host/adapters/clock.js'
import { normalizeSettings } from '../dist/app/settings.js'
import { createPaths } from '../dist/app/paths.js'
import { ObservabilityService } from '../dist/app/observability.js'
import { WorkflowService } from '../dist/app/workflow-service.js'
import { createWorkflowState } from '../dist/domain/workflow/checkpoint.js'
import { createStorageDomainPort, createWorkflowDomainSpec, WORKFLOW_DOMAIN_NAME } from '../dist/host/storage/session-domain.js'

async function tmp(prefix = 'psp-storage-') {
  return mkdtemp(join(tmpdir(), prefix))
}

function makeStack(root) {
  const clock = new FakeClock()
  const files = new NodeFilePort()
  const paths = createPaths(root)
  const settings = () => normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings, hostVersion: 'test' })
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings })
  return { root, clock, files, paths, obs, workflow }
}

function fakeDomain(initial = {}) {
  const map = new Map(Object.entries(initial))
  const state = { failPut: false, failGet: false, closed: 0 }
  const handle = {
    table: {
      get(sid) {
        if (state.failGet) throw new Error('domain get failed')
        return map.get(sid)
      },
      async put(sid, value) {
        if (state.failPut) throw new Error('domain put failed')
        map.set(sid, value)
      },
      async delete(sid) {
        return map.delete(sid)
      },
    },
    async close() {
      state.closed += 1
    },
  }
  return { map, state, handle }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('storageDomain adapter: spec constraints, schema validation and table delegation', async () => {
  const spec = createWorkflowDomainSpec()
  assert.equal(spec.name, WORKFLOW_DOMAIN_NAME)
  assert.match(WORKFLOW_DOMAIN_NAME, /^[a-z][a-z0-9_]*$/)
  assert.equal(spec.version, 1)
  assert.equal(spec.layout, 'per-record')
  assert.equal(spec.invalidRecords, 'backup-and-skip')
  const schema = spec.tables.sessions.valueSchema
  const valid = createWorkflowState('dom_1', 1000, 'on')
  assert.deepEqual(JSON.parse(JSON.stringify(schema.parse(valid))), JSON.parse(JSON.stringify(valid)))
  assert.throws(() => schema.parse({ bad: true }), /invalid pstack workflow state record/)
  assert.equal(createStorageDomainPort({ get: () => undefined }), undefined)

  const stored = new Map([['dom_1', valid]])
  let opened = 0
  let closed = 0
  const table = {
    get: (sid) => stored.get(sid),
    put: async (sid, value) => {
      stored.set(sid, value)
    },
    delete: async (sid) => stored.delete(sid),
  }
  const facility = {
    async open(received) {
      opened += 1
      assert.equal(received.name, WORKFLOW_DOMAIN_NAME)
      return {
        table: () => table,
        close: async () => {
          closed += 1
        },
      }
    },
  }
  const port = createStorageDomainPort({ get: (name) => (name === 'storageDomain' ? facility : undefined) })
  assert.ok(port)
  const handle = await port.open()
  assert.equal(opened, 1)
  assert.equal(handle.table.get('dom_1').mode, 'on')
  const next = createWorkflowState('dom_1', 2000, 'off')
  await handle.table.put('dom_1', next)
  assert.equal(handle.table.get('dom_1').mode, 'off')
  assert.equal(await handle.table.delete('dom_1'), true)
  assert.equal(handle.table.get('dom_1'), undefined)
  const wrong = createWorkflowState('dom_2', 3000, 'on')
  stored.set('dom_1', wrong)
  assert.equal(handle.table.get('dom_1'), undefined, '键与记录 sessionId 不一致时拒绝')
  stored.set('dom_1', { nope: 1 })
  assert.throws(() => handle.table.get('dom_1'), /invalid pstack workflow state record/)
  await handle.close()
  assert.equal(closed, 1)
})

test('workflow store: storageDomain primary with file mirror, load without file, and fallback on domain failure', async () => {
  const root = await tmp()
  const s = makeStack(root)
  const dom = fakeDomain()
  try {
    s.workflow.attachSessionDomain(dom.handle)
    assert.equal(s.workflow.storageStatus().backend, 'storageDomain')
    const r = await s.workflow.setMode('dom_ok', 'on')
    assert.equal(r.ok, true)
    assert.equal(dom.map.get('dom_ok')?.mode, 'on')
    assert.equal((await stat(join(s.paths.sessionsDir, 'dom_ok.json'))).isFile(), true, '文件侧车同步镜像')

    await s.files.remove(join(s.paths.sessionsDir, 'dom_ok.json'))
    s.workflow.resetMemoryForTest()
    assert.equal(await s.workflow.getMode('dom_ok'), 'on', '文件缺失时从 storageDomain 恢复')

    dom.state.failPut = true
    const fallback = await s.workflow.setMode('dom_ok', 'off')
    assert.equal(fallback.ok, true, 'storageDomain 失败时文件侧车兜底成功')
    assert.equal(s.workflow.storageStatus().backend, 'file-fallback')
    assert.equal(s.workflow.storageStatus().domainErrors, 1)
    const disk = JSON.parse(await s.files.readText(join(s.paths.sessionsDir, 'dom_ok.json')))
    assert.equal(disk.mode, 'off')

    dom.state.failPut = false
    const recovered = await s.workflow.setMode('dom_ok', 'on')
    assert.equal(recovered.ok, true)
    assert.equal(s.workflow.storageStatus().backend, 'storageDomain')
    assert.equal(dom.map.get('dom_ok')?.mode, 'on')
  } finally {
    await s.workflow.dispose()
    await s.obs.dispose()
    assert.equal(dom.state.closed >= 1, true, 'dispose 关闭 storageDomain 句柄')
    await rm(root, { recursive: true, force: true })
  }
})

test('workflow store: legacy file state imports into storageDomain on load and cache migration on attach', async () => {
  const root = await tmp()
  const s = makeStack(root)
  try {
    // 已加载缓存态：attach 时写入空的 storageDomain。
    assert.equal((await s.workflow.setMode('legacy_cached', 'on')).ok, true)
    const dom = fakeDomain()
    s.workflow.attachSessionDomain(dom.handle)
    await tick()
    assert.equal(dom.map.get('legacy_cached')?.mode, 'on', '已缓存文件态在 attach 时迁移到域存储')

    // 未加载文件态：attach 后 load 从文件恢复并导入 storageDomain。
    assert.equal((await s.workflow.setMode('legacy_unloaded', 'on')).ok, true)
    s.workflow.resetMemoryForTest()
    assert.equal(await s.workflow.getMode('legacy_unloaded'), 'on')
    assert.equal(dom.map.get('legacy_unloaded')?.mode, 'on', '从文件加载后导入 storageDomain')
  } finally {
    await s.workflow.dispose()
    await s.obs.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('workflow store: domain attach merges newer direction and both-backends failure reports PSTACK_STATE_IO', async () => {
  const root = await tmp()
  const s = makeStack(root)
  try {
    // 文件里有较新的状态；空 domain 在 attach 时必须接收它。
    const r = await s.workflow.setMode('mig_old', 'on')
    assert.equal(r.ok, true)
    const dom = fakeDomain()
    s.workflow.resetMemoryForTest()
    s.workflow.attachSessionDomain(dom.handle)
    await s.workflow.getMode('mig_old')
    await tick()
    assert.equal(dom.map.get('mig_old')?.mode, 'on')

    // domain 有更新的状态时，attach 用 domain 覆盖已缓存的旧文件状态。
    await s.workflow.setMode('mig_cached', 'off')
    const newer = { ...createWorkflowState('mig_cached', 9_999_999_999_999, 'on'), remindersUsed: 2 }
    const dom2 = fakeDomain({ mig_cached: newer })
    s.workflow.attachSessionDomain(dom2.handle)
    await tick()
    const st = await s.workflow.status('mig_cached')
    assert.equal(st.state.mode, 'on')
    assert.equal(st.state.remindersUsed, 2)

    // 两个后端都失败：返回 PSTACK_STATE_IO，但内存模式切换仍生效。
    dom2.state.failPut = true
    s.files.writeTextAtomic = async () => {
      throw new Error('disk full')
    }
    const failed = await s.workflow.setMode('mig_cached', 'off')
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'PSTACK_STATE_IO')
    const still = await s.workflow.status('mig_cached')
    assert.equal(still.state.mode, 'off', '落盘双失败仍不阻断当前会话内存生效')
  } finally {
    await s.workflow.dispose()
    await s.obs.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
