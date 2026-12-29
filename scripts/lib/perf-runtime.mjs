/** L7 运行时指标测量实现（apply 生命周期、空闲 CPU、子代理预检、服务/聚合/搜索/内存）。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostProbe } from '../../dist/host/compat/probe.js'
import { FakeClock } from '../../dist/host/adapters/clock.js'
import { DelegationService } from '../../dist/app/delegation-service.js'
import { normalizeSettings } from '../../dist/app/settings.js'
import { filterSkills } from '../../dist/shared/skill-filter.js'
import { buildSearchFixture, createFakeApplyCtx, createProbeCtx, createRuntimeFixture, percentile, round } from './perf-fixture.mjs'

async function withTempHome(prefix, fn) {
  const tmpHome = await mkdtemp(join(tmpdir(), prefix))
  const prevHome = process.env.PSTACK_PLUS_HOME
  process.env.PSTACK_PLUS_HOME = tmpHome
  try {
    return await fn()
  } finally {
    if (prevHome === undefined) delete process.env.PSTACK_PLUS_HOME
    else process.env.PSTACK_PLUS_HOME = prevHome
    await rm(tmpHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
}

async function measureApplyLifecycle() {
  return withTempHome('psp-perf-apply-', async () => {
    const { apply } = await import('../../dist/host/index.js')
    const applySamples = []
    const disposeSamples = []
    let leakRegistrations = 0
    for (let i = 0; i < 50; i += 1) {
      const fake = createFakeApplyCtx()
      const t0 = performance.now()
      apply(fake.ctx, {})
      applySamples.push(performance.now() - t0)
      disposeSamples.push(await fake.disposeAll(5))
      leakRegistrations += fake.stats().registrations
    }
    return {
      applyP95Ms: round(percentile(applySamples)),
      disposeP95Ms: round(percentile(disposeSamples)),
      mountUnmountLeakCount: leakRegistrations,
    }
  })
}

async function measureIdleCpu(idleMs) {
  return withTempHome('psp-perf-idle-', async () => {
    const { apply } = await import('../../dist/host/index.js')
    const fake = createFakeApplyCtx()
    try {
      apply(fake.ctx, {})
      await new Promise((r) => setTimeout(r, Math.min(300, Math.max(120, idleMs))))
      const start = process.cpuUsage()
      await new Promise((r) => setTimeout(r, idleMs))
      const delta = process.cpuUsage(start)
      return round(((delta.user + delta.system) / (idleMs * 1000)) * 100, 3)
    } finally {
      await fake.disposeAll(10)
    }
  })
}

async function measureSubagentPrecheck() {
  const clock = new FakeClock()
  const samples = []
  const obs = { increment() {}, recordError() {}, audit() {} }
  const picked = { kind: 'route', provider: 'anthropic', model: 'claude-a', effort: 'high', baseEffort: 'xhigh', vendor: 'anthropic' }
  const roles = {
    resolve: async () => ({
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
    }),
  }
  let t0 = 0
  const subagents = {
    available: () => true,
    capacityOf: () => undefined,
    start: async () => {
      samples.push(performance.now() - t0)
      return { childId: 'c', result: Promise.resolve({ ok: true, output: 'done', summary: 'ok', stopReason: 'completed' }) }
    },
    interrupt: async () => true,
  }
  const logger = { debug() {}, info() {}, warn() {}, error() {} }
  const svc = new DelegationService({
    subagents,
    roles,
    workflow: { recordError() {} },
    observability: obs,
    clock,
    logger,
    settings: () => normalizeSettings({}).settings,
  })
  try {
    for (let i = 0; i < 20; i += 1) {
      t0 = performance.now()
      await svc.delegate({ parentAgent: {}, parentSessionId: 's', role: 'bug-fix', prompt: 'x', preset: 'poteto-agent' })
    }
  } finally {
    await svc.dispose()
  }
  return round(percentile(samples))
}

async function measureRuntime() {
  const fixture = await createRuntimeFixture()
  try {
    const probe = new HostProbe(createProbeCtx())
    const probeSamples = []
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now()
      probe.refreshCapabilities()
      probeSamples.push(performance.now() - t0)
    }
    const rolesSamples = []
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now()
      await fixture.roles.resolveAll({ budgetOverride: 'medium' })
      rolesSamples.push(performance.now() - t0)
    }
    const modelSamples = []
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now()
      await fixture.catalog.snapshot(true)
      modelSamples.push(performance.now() - t0)
    }
    const skillViewSamples = []
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now()
      fixture.skills.listForUi()
      skillViewSamples.push(performance.now() - t0)
    }
    const searchData = buildSearchFixture(fixture.skills.candidates(), 60)
    const searchSamples = []
    for (let i = 0; i < 300; i += 1) {
      const t0 = performance.now()
      filterSkills(searchData, i % 3 === 0 ? 'goal' : i % 3 === 1 ? 'plan' : '', i % 5 === 0)
      searchSamples.push(performance.now() - t0)
    }
    const statusSamples = []
    const gc = typeof global.gc === 'function' ? global.gc : null
    if (gc) gc()
    const heapBefore = process.memoryUsage().heapUsed
    for (let i = 0; i < 50; i += 1) {
      const t0 = performance.now()
      await fixture.api.handle({ method: 'GET', path: '/summary' })
      statusSamples.push(performance.now() - t0)
    }
    if (gc) gc()
    const heapAfter = process.memoryUsage().heapUsed
    const memoryDeltaMb = Math.max(0, round((heapAfter - heapBefore) / (1024 * 1024), 3))
    return {
      capabilityProbeP95Ms: round(percentile(probeSamples)),
      rolesP95Ms: round(percentile(rolesSamples)),
      statusP95Ms: round(percentile(statusSamples)),
      modelsP95Ms: round(percentile(modelSamples)),
      skillCatalogViewMs: round(percentile(skillViewSamples)),
      skillSearchMsPer60: round(percentile(searchSamples, 95), 4),
      memoryDeltaMbAfter50Loops: memoryDeltaMb,
    }
  } finally {
    await fixture.cleanup()
  }
}

function minField(a, b, key) {
  return Math.min(a[key], b[key])
}

export async function collectPerfMetrics(opts = {}) {
  const idleMs = opts.idleMs ?? 2000
  // 每项计时独立采样两次取较低值：过滤瞬时系统负载/GC 抖动，真实性能回归在两次采样中都会出现。
  const l1 = await measureApplyLifecycle()
  const l2 = await measureApplyLifecycle()
  const lifecycle = {
    applyP95Ms: minField(l1, l2, 'applyP95Ms'),
    disposeP95Ms: minField(l1, l2, 'disposeP95Ms'),
    mountUnmountLeakCount: Math.max(l1.mountUnmountLeakCount, l2.mountUnmountLeakCount),
  }
  const r1 = await measureRuntime()
  const r2 = await measureRuntime()
  const runtime = {
    capabilityProbeP95Ms: minField(r1, r2, 'capabilityProbeP95Ms'),
    rolesP95Ms: minField(r1, r2, 'rolesP95Ms'),
    statusP95Ms: minField(r1, r2, 'statusP95Ms'),
    modelsP95Ms: minField(r1, r2, 'modelsP95Ms'),
    skillCatalogViewMs: minField(r1, r2, 'skillCatalogViewMs'),
    skillSearchMsPer60: minField(r1, r2, 'skillSearchMsPer60'),
    memoryDeltaMbAfter50Loops: Math.max(r1.memoryDeltaMbAfter50Loops, r2.memoryDeltaMbAfter50Loops),
  }
  const p1 = await measureSubagentPrecheck()
  const p2 = await measureSubagentPrecheck()
  const precheck = Math.min(p1, p2)
  const idleCpuPercent = await measureIdleCpu(idleMs)
  return {
    ...lifecycle,
    ...runtime,
    subagentPrecheckP95Ms: precheck,
    idleCpuPercent,
  }
}
