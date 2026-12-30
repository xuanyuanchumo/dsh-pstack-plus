// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { act, cleanup, render } from '@testing-library/react'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createUiKit } from '../src/client/ui'
import { OverviewTab } from '../src/client/tabs/OverviewTab'
import { apiGet } from '../src/client/api'

vi.mock('../src/client/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api')>()
  return {
    ...actual,
    apiGet: vi.fn(),
    apiPost: vi.fn(),
  }
})

const BUDGET_MS = 120
const BASELINE_FILE = join(process.cwd(), 'tests', 'baselines', 'ui-perf.json')

const summaryFixture = {
  plugin: { id: 'dsh-pstack-plus', version: '0.10.0', upstream: { version: '0.15.51', commit: '8b6f0a1' } },
  host: {
    version: '0.3.0-rc.5',
    nodeVersion: 'v24.22.3',
    presetsRegistered: ['poteto-agent', 'comment-sicko', 'pstack-readonly'],
    storage: '/tmp/psh',
    mode: 'ok',
    capabilities: {
      tools: true,
      toolsRestrict: true,
      commands: true,
      skills: true,
      systemPrompt: true,
      webServer: true,
      storageDomain: true,
      typertGateway: true,
    },
    storageBackend: 'storageDomain',
  },
  storage: { backend: 'storageDomain', domain: 'pstack_plus_sessions', open: true, mirroredSessions: 2, dirtySessions: 0, lastError: null },
  mode: { overall: 'ok' },
  settings: {
    skillsEnabled: true,
    rolesEnabled: true,
    delegateEnabled: true,
    workflowEnabled: true,
    defaultMode: 'on',
    scriptsEnabled: true,
    uiEnabled: true,
  },
  workflow: {
    enabled: true,
    defaultMode: 'on',
    restrictNativeTools: true,
    toolRestriction: null,
    maxRemindersPerSession: 8,
    checkpoint: { firstTurns: 6, firstUsagePercent: 70, intervalTurns: 6 },
  },
  roles: {
    revision: 'abcdef123456',
    source: 'file',
    readOnly: false,
    configured: 2,
    total: 9,
    problemRoles: 0,
    degradedRoles: 0,
    budget: 'medium',
    backupAvailable: false,
  },
  catalog: { ok: true, providers: 3, failedProviders: [], models: 12, policyMode: 'unrestricted', defaultRoute: null, fetchedAt: 1 },
  skills: { enabled: true, total: 60, available: 60, modelInvocable: 1, compiledHash: 'abcdef0123456789', error: null },
  scripts: { enabled: true, recentJobs: [], activeJobs: 0 },
  presets: {
    registered: ['poteto-agent', 'comment-sicko', 'pstack-readonly'],
    delegate: {
      provider: 'fork',
      strategy: 'prompt-fallback',
      nativePresets: [],
      promptFallbackPresets: ['poteto-agent', 'comment-sicko', 'pstack-readonly'],
      reason: 'provider-lacks-agentPreset',
    },
  },
  recentErrors: [],
  counters: {},
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

afterEach(() => {
  cleanup()
})

test('L7 总览首屏渲染基准：OverviewTab 异步数据首屏 ≤120ms（可选基线更新/门禁）', async () => {
  vi.mocked(apiGet).mockImplementation(async (path: string) => (path === '/summary' ? summaryFixture : { available: false, state: {} }))
  const ui = createUiKit(React)
  const samples: number[] = []
  for (let i = 0; i < 12; i += 1) {
    const t0 = performance.now()
    const { container, unmount } = render(React.createElement(OverviewTab, { locale: 'zh', ui }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const elapsed = performance.now() - t0
    expect(container.querySelectorAll('.psp-kpi').length).toBe(4)
    if (i >= 2) samples.push(elapsed)
    unmount()
  }
  const metric = Math.round(p95(samples) * 100) / 100
  expect(metric).toBeLessThanOrEqual(BUDGET_MS)
  if (process.env.PSTACK_UI_PERF_UPDATE === '1') {
    const payload = {
      version: 1,
      measurement:
        'OverviewTab async first meaningful render under jsdom + React 18 + testing-library; p95 of 10 warm samples after 2 warmups',
      budgetMs: BUDGET_MS,
      regressionTolerance: 2.5,
      baseline: { overviewFirstRenderP95Ms: metric },
    }
    writeFileSync(BASELINE_FILE, `${JSON.stringify(payload, null, 2)}\n`)
  }
  if (process.env.PSTACK_UI_PERF_GATE === '1') {
    expect(existsSync(BASELINE_FILE)).toBe(true)
    const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as {
      budgetMs: number
      regressionTolerance?: number
      baseline: { overviewFirstRenderP95Ms: number }
    }
    expect(baseline.budgetMs).toBe(BUDGET_MS)
    const base = baseline.baseline.overviewFirstRenderP95Ms
    const ceiling = Math.max(base * (baseline.regressionTolerance ?? 2.5), base + 20)
    expect(
      metric,
      `render p95 ${metric}ms > baseline ceiling ${Math.round(ceiling * 100) / 100}ms (baseline ${base}ms)`,
    ).toBeLessThanOrEqual(ceiling)
  }
})
