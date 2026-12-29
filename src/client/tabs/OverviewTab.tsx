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
      setToast('请填写会话 ID')
      return
    }
    setWfBusy(true)
    try {
      const r = await apiPost<{ state: WorkflowState }>('/mode', { sessionId: sid, mode })
      setWf(r.state)
      setToast(mode === 'compact' ? '已重置压缩后工作流状态' : `工作流模式：${mode}`)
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
      {toast && <Toast text={toast} tone="info" onClose={() => setToast(null)} />}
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
              <span className="psp-kpi__label">宿主 / 模式</span>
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
              <span className="psp-kpi__label">角色配置</span>
              <strong className="psp-kpi__value">
                {data.roles.configured}/{data.roles.total} · {data.roles.budget}
              </strong>
              <span className="psp-kpi__hint">
                {`修订 ${data.roles.revision.slice(0, 8)} · 源 ${data.roles.source}`}
                {data.roles.problemRoles ? ` · 问题 ${data.roles.problemRoles}` : ''}
                {data.roles.degradedRoles ? ` · 降级 ${data.roles.degradedRoles}` : ''}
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
              <span className="psp-kpi__label">模型目录</span>
              <strong className="psp-kpi__value">
                {data.catalog.models} 模型 · {data.catalog.providers} providers
              </strong>
              <span className="psp-kpi__hint">
                {`策略 ${data.catalog.policyMode}`}
                {data.catalog.defaultRoute ? ` · 默认 ${data.catalog.defaultRoute.provider}/${data.catalog.defaultRoute.model}` : ''}
                {data.catalog.ok ? '' : ' · 不可用'}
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
              <span className="psp-kpi__label">技能 / 脚本</span>
              <strong className="psp-kpi__value">
                {data.skills.available}/{data.skills.total} 技能 · {data.scripts.activeJobs} 运行中
              </strong>
              <span className="psp-kpi__hint">
                compiled {data.skills.compiledHash.slice(0, 10) || '—'} · 技能提供器 {data.skills.enabled ? '开' : '关'}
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
                  placeholder="例如 0199… 或会话 UUID"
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
                  提醒 {wf?.remindersUsed ?? 0}/{data.workflow.maxRemindersPerSession}
                </Badge>
                {wf?.compactPending && <Badge tone="warn">压缩待重置</Badge>}
              </div>
              <p className="psp-muted">
                {`检查点：首轮阈值 turn≥${data.workflow.checkpoint.firstTurns} 或上下文≥${data.workflow.checkpoint.firstUsagePercent}%，此后每 ${data.workflow.checkpoint.intervalTurns} 轮提醒一次；压缩后自动重置。`}
                提醒经宿主 runtime-context 注入，不污染对话消息。
              </p>
            </Card>

            <Card title="运行环境" extra={<Badge tone={data.mode.overall === 'ok' ? 'ok' : 'warn'}>{data.mode.overall}</Badge>}>
              <dl className="psp-dl">
                <dt>插件版本</dt>
                <dd>
                  {data.plugin.id} v{data.plugin.version}
                </dd>
                <dt>数据目录</dt>
                <dd className="psp-mono psp-break">{data.host.storage}</dd>
                <dt>委派预设</dt>
                <dd>
                  {data.presets.registered.length ? data.presets.registered.join(' · ') : '—'}
                  {data.presets.delegate && (
                    <span>
                      {' '}
                      <Badge tone={data.presets.delegate.strategy === 'native' ? 'ok' : 'info'}>{data.presets.delegate.strategy}</Badge>
                    </span>
                  )}
                </dd>
                <dt>宿主能力</dt>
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
                <dt>技能编译哈希</dt>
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
