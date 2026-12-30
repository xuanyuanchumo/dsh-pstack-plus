import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { apiGet, apiPost, describeError } from '../api'
import type { PstackSummary, WorkflowState } from '../types'
import { makeT, type Locale } from '../i18n'
import { createUiKit } from '../ui'

export function OverviewTab(props: { locale: Locale; ui: ReturnType<typeof createUiKit> }): JSX.Element {
  const { ui, locale } = props
  const t = makeT(locale)
  const { Card, Badge, Button, ErrorBanner, Loading, Toast } = ui
  const [data, setData] = useState<PstackSummary | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState<string>(() => {
    try {
      return localStorage.getItem('psp.sessionId') ?? ''
    } catch {
      return ''
    }
  })
  const [wf, setWf] = useState<WorkflowState | null>(null)
  const [wfBusy, setWfBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setErr(null)
    try {
      setData(await apiGet<PstackSummary>('/summary'))
    } catch (e) {
      setErr(describeError(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!sessionId.trim()) {
      setWf(null)
      return
    }
    try {
      localStorage.setItem('psp.sessionId', sessionId.trim())
    } catch {
      /* ignore */
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      apiGet<{ available: boolean; state: WorkflowState }>(`/workflow?session_id=${encodeURIComponent(sessionId.trim())}`)
        .then((r) => {
          if (!cancelled) setWf(r.state)
        })
        .catch(() => {
          if (!cancelled) setWf(null)
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [sessionId])

  const changeMode = async (mode: 'on' | 'off' | 'compact'): Promise<void> => {
    const sid = sessionId.trim()
    if (!sid) {
      setToast(t('sessionRequired'))
      return
    }
    setWfBusy(true)
    try {
      const r = await apiPost<{ state: WorkflowState }>('/mode', { sessionId: sid, mode })
      setWf(r.state)
      setToast(mode === 'compact' ? t('wfToastCompact') : t('wfModeToast', { mode }))
      void load()
    } catch (e) {
      setToast(describeError(e))
    } finally {
      setWfBusy(false)
    }
  }

  if (loading && !data) return <Loading label={t('loading')} />
  return (
    <div className="psp-tab">
      <ErrorBanner
        message={err}
        onRetry={() => {
          void load()
        }}
        retryLabel={t('retry')}
      />
      {toast && <Toast text={toast} tone="info" onClose={() => setToast(null)} closeLabel={t('close')} />}
      {data && (
        <>
          <div className="psp-kpis">
            <button
              type="button"
              className={`psp-kpi${data.mode.overall === 'ok' ? '' : ' psp-kpi--warn'}`}
              onClick={() => {
                void load()
              }}
              title={t('refresh')}
            >
              <span className="psp-kpi__label">{t('kpiHostMode')}</span>
              <strong className="psp-kpi__value">
                {data.host.version ?? t('unknown')} · {data.mode.overall}
              </strong>
              <span className="psp-kpi__hint">
                node {data.host.nodeVersion} · {data.mode.reason ?? `pstack v${data.plugin.version}`}
              </span>
            </button>
            <button
              type="button"
              className="psp-kpi"
              onClick={() => {
                void load()
              }}
              title={t('refresh')}
            >
              <span className="psp-kpi__label">{t('kpiRoles')}</span>
              <strong className="psp-kpi__value">
                {data.roles.configured}/{data.roles.total} · {data.roles.budget}
              </strong>
              <span className="psp-kpi__hint">
                {t('kpiRolesHint', { revision: data.roles.revision.slice(0, 8), source: data.roles.source })}
                {data.roles.problemRoles ? t('kpiRolesProblem', { count: data.roles.problemRoles }) : ''}
                {data.roles.degradedRoles ? t('kpiRolesDegraded', { count: data.roles.degradedRoles }) : ''}
              </span>
            </button>
            <button
              type="button"
              className="psp-kpi"
              onClick={() => {
                void load()
              }}
              title={t('refresh')}
            >
              <span className="psp-kpi__label">{t('kpiCatalog')}</span>
              <strong className="psp-kpi__value">
                {t('kpiCatalogValue', { models: data.catalog.models, providers: data.catalog.providers })}
              </strong>
              <span className="psp-kpi__hint">
                {t('kpiPolicy', { mode: data.catalog.policyMode })}
                {data.catalog.defaultRoute
                  ? t('kpiDefaultRoute', { provider: data.catalog.defaultRoute.provider, model: data.catalog.defaultRoute.model })
                  : ''}
                {data.catalog.ok ? '' : t('kpiUnavailable')}
              </span>
            </button>
            <button
              type="button"
              className="psp-kpi"
              onClick={() => {
                void load()
              }}
              title={t('refresh')}
            >
              <span className="psp-kpi__label">{t('kpiSkillsScripts')}</span>
              <strong className="psp-kpi__value">
                {t('kpiSkillsValue', { available: data.skills.available, total: data.skills.total, active: data.scripts.activeJobs })}
              </strong>
              <span className="psp-kpi__hint">
                {t('kpiSkillsHash', {
                  hash: data.skills.compiledHash.slice(0, 10) || '—',
                  state: data.skills.enabled ? t('stateOn') : t('stateOff'),
                })}
              </span>
            </button>
          </div>

          <div className="psp-grid psp-grid--2">
            <Card
              title={t('workflowTitle')}
              extra={<Badge tone={data.workflow.enabled ? 'ok' : 'muted'}>{data.workflow.enabled ? t('enabled') : t('disabled')}</Badge>}
            >
              <div className="psp-field">
                <label htmlFor="psp-session-id">{t('workflowSession')}</label>
                <input
                  id="psp-session-id"
                  className="psp-input"
                  value={sessionId}
                  onChange={(e) => setSessionId(e.target.value)}
                  placeholder={t('sessionPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
              <div className="psp-row psp-row--wrap">
                <Button
                  onClick={() => {
                    void changeMode('on')
                  }}
                  disabled={!sessionId.trim() || wfBusy}
                  busy={wfBusy}
                >
                  {t('workflowOn')}
                </Button>
                <Button
                  onClick={() => {
                    void changeMode('off')
                  }}
                  disabled={!sessionId.trim() || wfBusy}
                >
                  {t('workflowOff')}
                </Button>
                <Button
                  onClick={() => {
                    void changeMode('compact')
                  }}
                  disabled={!sessionId.trim() || wfBusy}
                >
                  {t('workflowCompact')}
                </Button>
                <Badge tone={wf?.mode === 'on' ? 'ok' : 'muted'}>mode: {wf?.mode ?? '—'}</Badge>
                <Badge tone="info">
                  {t('workflowReminders', { used: wf?.remindersUsed ?? 0, max: data.workflow.maxRemindersPerSession })}
                </Badge>
                {wf?.compactPending && <Badge tone="warn">{t('workflowCompactPending')}</Badge>}
              </div>
              <p className="psp-muted">
                {t('workflowCheckpoint', {
                  turns: data.workflow.checkpoint.firstTurns,
                  usage: data.workflow.checkpoint.firstUsagePercent,
                  interval: data.workflow.checkpoint.intervalTurns,
                })}
              </p>
            </Card>

            <Card title={t('runtimeTitle')} extra={<Badge tone={data.mode.overall === 'ok' ? 'ok' : 'warn'}>{data.mode.overall}</Badge>}>
              <dl className="psp-dl">
                <dt>{t('runtimePluginVersion')}</dt>
                <dd>
                  {data.plugin.id} v{data.plugin.version}
                </dd>
                <dt>{t('runtimeDataDir')}</dt>
                <dd className="psp-mono psp-break">{data.host.storage}</dd>
                <dt>{t('runtimePresets')}</dt>
                <dd>
                  {data.presets.registered.length ? data.presets.registered.join(' · ') : '—'}
                  {data.presets.delegate && (
                    <span>
                      {' '}
                      <Badge tone={data.presets.delegate.strategy === 'native' ? 'ok' : 'info'}>{data.presets.delegate.strategy}</Badge>
                    </span>
                  )}
                </dd>
                <dt>{t('runtimeCapabilities')}</dt>
                <dd className="psp-chips">
                  {data.host.capabilities
                    ? Object.entries(data.host.capabilities)
                        .filter(([, v]) => v)
                        .map(([k]) => (
                          <Badge key={k} tone="info">
                            {k}
                          </Badge>
                        ))
                    : '—'}
                </dd>
                <dt>{t('runtimeCompiledHash')}</dt>
                <dd className="psp-mono">{data.skills.compiledHash || '—'}</dd>
              </dl>
            </Card>
          </div>

          {data.recentErrors.length > 0 && (
            <Card title={t('errorsTitle')}>
              <ul className="psp-list">
                {data.recentErrors.map((e, i) => (
                  <li key={`${e.ts}-${i}`} className="psp-list__item">
                    <Badge tone="fail">{e.code}</Badge>
                    <span className="psp-break">{e.message}</span>
                    <span className="psp-muted psp-mono">{e.correlationId}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
