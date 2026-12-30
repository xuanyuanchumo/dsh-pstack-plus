import * as React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { ApiCallError, apiGet, apiPost, describeError } from '../api'
import type { DoctorReport, MetricsPayload, RolesPayload } from '../types'
import { makeT, type Locale } from '../i18n'
import { createUiKit } from '../ui'

const STATUS_TONE: Record<string, 'ok' | 'warn' | 'fail' | 'muted'> = { ok: 'ok', warn: 'warn', fail: 'fail', skipped: 'muted' }

export function DoctorTab(props: { locale: Locale; ui: ReturnType<typeof createUiKit> }): JSX.Element {
  const { ui, locale } = props
  const t = makeT(locale)
  const { Card, Badge, Button, ErrorBanner, Loading, Empty, Toast } = ui
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [metrics, setMetrics] = useState<MetricsPayload | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'fail' | 'info' } | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setErr(null)
    try {
      const [d, m] = await Promise.all([apiGet<DoctorReport>('/doctor'), apiGet<MetricsPayload>('/metrics')])
      setReport(d)
      setMetrics(m)
    } catch (e) {
      setErr(describeError(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const repair = async (): Promise<void> => {
    if (!window.confirm(t('confirmRepair'))) return
    setBusy('repair')
    setToast(null)
    try {
      const r = await apiPost<RolesPayload & { note?: string }>('/doctor/repair', {})
      setToast({ text: r.note ?? t('repairDone'), tone: 'ok' })
      await load()
    } catch (e) {
      if (e instanceof ApiCallError && e.code === 'PSTACK_CFG_CONFLICT') {
        setToast({ text: t('conflictHint'), tone: 'fail' })
        await load()
      } else setToast({ text: describeError(e), tone: 'fail' })
    } finally {
      setBusy(null)
    }
  }

  const cleanup = async (): Promise<void> => {
    setBusy('cleanup')
    setToast(null)
    try {
      const r = await apiPost<{ scratchRemoved: number; note?: string }>('/maintenance/cleanup', {})
      setToast({ text: t('cleanupDone', { count: r.scratchRemoved }), tone: 'ok' })
      await load()
    } catch (e) {
      setToast({ text: describeError(e), tone: 'fail' })
    } finally {
      setBusy(null)
    }
  }

  if (loading && !report) return <Loading label={t('loading')} />
  const counters = (metrics?.metrics as { counters?: Record<string, number> } | undefined)?.counters ?? {}

  return (
    <div className="psp-tab">
      <ErrorBanner
        message={err}
        onRetry={() => {
          void load()
        }}
        retryLabel={t('retry')}
      />
      {toast && <Toast text={toast.text} tone={toast.tone} onClose={() => setToast(null)} closeLabel={t('close')} />}
      <Card
        title={`${t('doctorTitle')}${report ? ` · ${report.overall}` : ''}`}
        extra={
          <div className="psp-row psp-row--wrap">
            <Button
              variant="subtle"
              onClick={() => {
                void load()
              }}
              busy={loading}
            >
              {t('runDoctor')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                void repair()
              }}
              busy={busy === 'repair'}
            >
              {t('repairConfig')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                void cleanup()
              }}
              busy={busy === 'cleanup'}
            >
              {t('cleanup')}
            </Button>
          </div>
        }
      >
        {!report ? (
          <Empty text={t('noData')} />
        ) : (
          <>
            <p className="psp-muted">
              {t('doctorHostInfo', { version: report.host.version })} <span className="psp-mono psp-break">{report.host.dshHome}</span>
            </p>
            <ul className="psp-checks">
              {report.checks.map((c) => (
                <li key={c.id} className={`psp-check psp-check--${c.status}`}>
                  <div className="psp-check__head">
                    <Badge tone={STATUS_TONE[c.status] ?? 'muted'}>{c.status}</Badge>
                    <strong>{c.title}</strong>
                    {c.ms !== undefined && <span className="psp-muted psp-mono">{c.ms}ms</span>}
                  </div>
                  <div className="psp-check__detail">{c.detail}</div>
                  {c.hint && <div className="psp-check__hint">{t('hintPrefix', { hint: c.hint })}</div>}
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <div className="psp-grid psp-grid--2">
        <Card title={t('errorsTitle')}>
          {!metrics || metrics.errors.length === 0 ? (
            <Empty text={t('noData')} />
          ) : (
            <ul className="psp-list">
              {metrics.errors
                .slice()
                .reverse()
                .map((e, i) => (
                  <li key={`${e.ts}-${i}`} className="psp-list__item">
                    <Badge tone="fail">{e.code}</Badge>
                    <span className="psp-break">{e.message}</span>
                    <span className="psp-muted psp-mono">{e.correlationId}</span>
                  </li>
                ))}
            </ul>
          )}
        </Card>
        <Card title={t('jobsTitle')}>
          {!metrics || metrics.jobs.length === 0 ? (
            <Empty text={t('noData')} />
          ) : (
            <ul className="psp-list">
              {metrics.jobs.map((j) => (
                <li key={j.jobId} className="psp-list__item">
                  <Badge tone={j.status === 'succeeded' ? 'ok' : j.status === 'running' ? 'info' : 'warn'}>{j.status}</Badge>
                  <strong>{j.scriptId}</strong>
                  <span className="psp-muted psp-mono">{j.jobId}</span>
                  <span className="psp-muted">{j.durationMs !== undefined ? `${j.durationMs}ms` : '…'}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="psp-grid psp-grid--2">
        <Card title={t('metricsTitle')}>
          {Object.keys(counters).length === 0 ? (
            <Empty text={t('noData')} />
          ) : (
            <div className="psp-kv-table" role="table" aria-label={t('metricsTitle')}>
              {Object.entries(counters)
                .sort(([a], [b]) => a.localeCompare(b))
                .slice(0, 40)
                .map(([k, v]) => (
                  <div className="psp-kv-row" role="row" key={k}>
                    <span role="cell" className="psp-mono psp-break">
                      {k}
                    </span>
                    <strong role="cell">{v}</strong>
                  </div>
                ))}
            </div>
          )}
        </Card>
        <Card title={t('logsTitle')}>
          {!metrics || metrics.logs.length === 0 ? (
            <Empty text={t('noData')} />
          ) : (
            <ul className="psp-logs">
              {metrics.logs
                .slice()
                .reverse()
                .slice(0, 60)
                .map((l, i) => (
                  <li key={`${l.ts}-${i}`} className={`psp-log psp-log--${l.level}`}>
                    <span className="psp-mono psp-muted">{l.ts.slice(11, 19)}</span>
                    <Badge tone={l.level === 'error' ? 'fail' : l.level === 'warn' ? 'warn' : 'muted'}>{l.level}</Badge>
                    <span className="psp-break">{l.msg}</span>
                  </li>
                ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  )
}
