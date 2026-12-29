/** 面板 summary 聚合构建（与路由分发解耦，供 api-handler 调用）。 */
import {
  PLUGIN_ID,
  PLUGIN_VERSION,
  PROJECT_GITHUB_URL,
  PROJECT_ISSUES_URL,
  PROJECT_LATEST_TARBALL_URL,
  PROJECT_LICENSE,
  PROJECT_OWNER_URL,
  PROJECT_RELEASES_URL,
  ROLE_DEFS,
  UPSTREAM_META,
} from '../shared/constants.js'
import type { ApiDeps } from './api-types.js'

export async function buildSummary(deps: ApiDeps): Promise<Record<string, unknown>> {
  const [info, policy, snap] = await Promise.all([deps.roles.snapshotInfo(), deps.catalog.resolvePolicy(), deps.catalog.snapshot()])
  const all = await deps.roles.resolveAll({ budgetOverride: info.budget })
  const skillUi = deps.skills.listForUi()
  const settings = deps.settings()
  const jobs = deps.scripts.listJobs(6)
  const counters = deps.observability.countersSnapshot()
  const configured = all.roles.filter((r) => r.configured).length
  const problems = all.roles.filter((r) => r.problems.length > 0 && r.via === 'error').length
  const degraded = all.roles.filter((r) => r.degraded).length
  return {
    plugin: {
      id: PLUGIN_ID,
      version: PLUGIN_VERSION,
      license: PROJECT_LICENSE,
      upstream: UPSTREAM_META,
      repository: {
        owner: 'xuanyuanchumo',
        url: PROJECT_GITHUB_URL,
        ownerUrl: PROJECT_OWNER_URL,
        releasesUrl: PROJECT_RELEASES_URL,
        issuesUrl: PROJECT_ISSUES_URL,
        releaseTarballUrl: PROJECT_LATEST_TARBALL_URL,
      },
    },
    host: deps.host,
    storage: deps.workflow.storageStatus(),
    mode: {
      overall: deps.host.mode === 'readonly' ? 'readonly' : 'ok',
      ...(deps.host.reason ? { reason: deps.host.reason } : {}),
    },
    settings: {
      skillsEnabled: settings.skillsEnabled,
      rolesEnabled: settings.rolesEnabled,
      delegateEnabled: settings.delegate.enabled,
      workflowEnabled: settings.workflow.enabled,
      defaultMode: settings.workflow.defaultMode,
      scriptsEnabled: settings.scripts.enabled,
      uiEnabled: settings.uiEnabled,
    },
    workflow: {
      enabled: settings.workflow.enabled,
      defaultMode: settings.workflow.defaultMode,
      restrictNativeTools: settings.workflow.restrictNativeTools,
      toolRestriction: deps.host.toolRestriction ?? null,
      maxRemindersPerSession: settings.workflow.maxRemindersPerSession,
      checkpoint: {
        firstTurns: settings.workflow.firstTurns,
        firstUsagePercent: settings.workflow.firstUsagePercent,
        intervalTurns: settings.workflow.intervalTurns,
      },
    },
    roles: {
      revision: info.revision,
      source: info.source,
      readOnly: info.readOnly,
      configured,
      total: ROLE_DEFS.length,
      problemRoles: problems,
      degradedRoles: degraded,
      budget: info.budget,
      backupAvailable: info.backupAvailable,
      ...(info.lastCorruption ? { lastCorruption: info.lastCorruption } : {}),
    },
    catalog: {
      ok: snap.ok,
      providers: snap.providers.filter((p) => p.status === 'ok').length,
      failedProviders: snap.errors.map((e) => e.provider),
      models: snap.providers.reduce((n, p) => n + p.models.length, 0),
      policyMode: policy.mode,
      defaultRoute: policy.defaultRoute ?? null,
      fetchedAt: snap.fetchedAt,
    },
    skills: {
      enabled: settings.skillsEnabled,
      total: skillUi.skills.length,
      available: skillUi.skills.filter((s) => s.available).length,
      modelInvocable: skillUi.skills.filter((s) => s.modelInvocable).length,
      compiledHash: skillUi.compiledHash,
      error: skillUi.error,
    },
    scripts: { enabled: settings.scripts.enabled, recentJobs: jobs, activeJobs: jobs.filter((j) => j.status === 'running').length },
    presets: { registered: deps.host.presetsRegistered, ...(deps.presetStatus ? { delegate: deps.presetStatus() } : {}) },
    recentErrors: deps.observability.recentErrors(5),
    counters,
  }
}
