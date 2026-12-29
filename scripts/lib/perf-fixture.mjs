/**
 * L7 性能基准共用夹具：伪 Cordis 上下文、运行时服务装配、分位数与字节统计。
 * 供 scripts/perf-metrics.mjs 与其单测使用；不参与生产构建。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NodeFilePort } from '../../dist/host/adapters/node-files.js'
import { FakeClock } from '../../dist/host/adapters/clock.js'
import { createPaths } from '../../dist/app/paths.js'
import { normalizeSettings } from '../../dist/app/settings.js'
import { ObservabilityService } from '../../dist/app/observability.js'
import { SkillCatalog } from '../../dist/app/skill-catalog.js'
import { ModelCatalogService } from '../../dist/app/model-catalog.js'
import { RoleService } from '../../dist/app/role-service.js'
import { WorkflowService } from '../../dist/app/workflow-service.js'
import { PstackApi } from '../../dist/app/api-handler.js'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export function percentile(values, p = 95) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

export function round(value, digits = 3) {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/** 最小 Cordis 上下文：跟踪 listener/effect 数量，用于 apply/dispose/泄漏基准。 */
export function createFakeApplyCtx() {
  const listeners = new Map()
  const activeEffects = new Set()
  let totalListeners = 0
  const ctx = {
    get: () => undefined,
    on: (event, fn) => {
      const arr = listeners.get(event) ?? []
      arr.push(fn)
      listeners.set(event, arr)
      totalListeners += 1
      return () => {
        const cur = listeners.get(event) ?? []
        const i = cur.indexOf(fn)
        if (i >= 0) {
          cur.splice(i, 1)
          totalListeners -= 1
        }
      }
    },
    effect: (fn) => {
      const cleanup = fn()
      const record = {
        active: true,
        dispose() {
          if (!record.active) return
          record.active = false
          activeEffects.delete(record)
          if (typeof cleanup === 'function') cleanup()
          else if (cleanup && typeof cleanup.dispose === 'function') cleanup.dispose()
        },
      }
      activeEffects.add(record)
      return record
    },
    reflect: { provide: () => () => {} },
  }
  return {
    ctx,
    stats: () => ({
      listeners: totalListeners,
      effects: activeEffects.size,
      registrations: totalListeners + activeEffects.size,
    }),
    async disposeAll(settleMs = 6) {
      const started = performance.now()
      for (const record of [...activeEffects].reverse()) {
        try {
          record.dispose()
        } catch {
          /* isolate */
        }
      }
      await new Promise((r) => setTimeout(r, settleMs))
      return performance.now() - started
    },
  }
}

export function createProbeCtx() {
  const service = new Proxy(
    {},
    {
      get: (_t, prop) => (prop === 'then' ? undefined : () => ({})),
    },
  )
  return { get: () => service, hostVersion: '0.3.0-rc.5' }
}

/** 装配真实 app 服务（临时目录 + 假目录端口），用于 roles/status/models/skills 指标。 */
export async function createRuntimeFixture() {
  const home = await mkdtemp(join(tmpdir(), 'psp-perf-'))
  const files = new NodeFilePort()
  const clock = new FakeClock()
  const paths = createPaths(home)
  const settings = normalizeSettings({}).settings
  const obs = new ObservabilityService({ files, clock, paths, settings: () => settings, hostVersion: '0.3.0-rc.5' })
  await obs.init()
  const providers = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, name: `Provider ${i}` }))
  const catalogPort = {
    available: () => true,
    policy: async () => ({ allowedRoutes: undefined, defaultRoute: undefined }),
    providers: async () => providers,
    models: async (providerId) =>
      Array.from({ length: 5 }, (_, j) => ({
        id: `m${j}`,
        name: `Model ${j}`,
        provider: providerId,
      })),
    detail: async () => {
      throw new Error('not used in perf fixture')
    },
  }
  const catalog = new ModelCatalogService(catalogPort, clock, obs)
  const roles = new RoleService({ files, clock, paths, catalog, observability: obs, logger: obs, settings: () => settings })
  await roles.load()
  const skills = new SkillCatalog({ files, logger: obs, distDir: join(ROOT, 'skills', 'dist'), settings: () => settings })
  await skills.init()
  const workflow = new WorkflowService({ files, clock, paths, observability: obs, logger: obs, settings: () => settings })
  const host = {
    version: '0.3.0-rc.5',
    nodeVersion: process.version,
    presetsRegistered: ['poteto-agent'],
    storage: paths.base,
    mode: 'ok',
    capabilities: { tools: true },
  }
  const api = new PstackApi({
    roles,
    catalog,
    skills,
    workflow,
    scripts: { listJobs: () => [] },
    doctor: { run: async () => ({ overall: 'ok', checks: [] }) },
    observability: obs,
    settings: () => settings,
    host,
    pluginRoot: ROOT,
    presetStatus: () => ({
      provider: 'fork',
      providerSupportsPreset: false,
      inheritsParentContext: true,
      hostPresets: [],
      brokenHostPresets: [],
      nativePresets: [],
      promptFallbackPresets: ['poteto-agent', 'comment-sicko', 'pstack-readonly'],
      strategy: 'prompt-fallback',
      reason: 'provider-lacks-agentPreset',
    }),
  })
  return {
    home,
    files,
    clock,
    paths,
    settings,
    obs,
    catalog,
    roles,
    skills,
    workflow,
    api,
    async cleanup() {
      await Promise.allSettled([obs.flush(), workflow.dispose()])
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    },
  }
}

/** 60 项技能搜索基线样例（真实技能列表超过 60 时截取；不足时循环填充）。 */
export function buildSearchFixture(items, size = 60) {
  const base = items.length ? items : [{ name: 'goal', description: 'Goal tracking', category: 'planning', modelInvocable: true }]
  const out = []
  for (let i = 0; i < size; i += 1) {
    const item = base[i % base.length]
    const name = typeof item.name === 'string' && item.name ? item.name : `skill-${i}`
    out.push({
      name: i < base.length ? name : `${name}-${i}`,
      description: typeof item.description === 'string' ? item.description : '',
      category: typeof item.category === 'string' ? item.category : '',
      modelInvocable: Boolean(item.modelInvocable),
    })
  }
  return out
}
