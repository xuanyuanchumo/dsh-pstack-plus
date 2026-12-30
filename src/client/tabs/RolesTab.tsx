import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ApiCallError, apiGet, apiPost, apiPut, describeError } from '../api'
import type { CatalogPayload, RolesPayload } from '../types'
import { makeT, type Locale } from '../i18n'
import { createUiKit } from '../ui'
import { RoleEntryRow, entryLabel, type DraftEntry } from '../roles/RoleEditor'

type DraftMap = Record<string, DraftEntry[]>

function cloneEntries(roles: Record<string, { entries: DraftEntry[] }>): DraftMap {
  const out: DraftMap = {}
  for (const [k, v] of Object.entries(roles))
    out[k] = Array.isArray(v.entries) ? v.entries.map((e) => (typeof e === 'string' ? e : { ...e })) : []
  return out
}

export function RolesTab(props: { locale: Locale; ui: ReturnType<typeof createUiKit> }): JSX.Element {
  const { ui, locale } = props
  const t = makeT(locale)
  const { Card, Badge, Button, ErrorBanner, Loading, Empty, Toast } = ui
  const [data, setData] = useState<RolesPayload | null>(null)
  const [catalog, setCatalog] = useState<CatalogPayload | null>(null)
  const [draft, setDraft] = useState<DraftMap>({})
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'fail' | 'info' } | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setErr(null)
    try {
      const [r, c] = await Promise.all([apiGet<RolesPayload>('/roles'), apiGet<CatalogPayload>('/catalog')])
      setData(r)
      setCatalog(c)
      setDraft(cloneEntries(r.doc.roles))
    } catch (e) {
      setErr(describeError(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const dirty = useMemo(() => {
    if (!data) return false
    return JSON.stringify(draft) !== JSON.stringify(cloneEntries(data.doc.roles))
  }, [draft, data])

  const updateEntries = (role: string, entries: DraftEntry[]): void => {
    setDraft((prev) => ({ ...prev, [role]: entries }))
  }

  const handleConflict = async (e: unknown): Promise<boolean> => {
    if (e instanceof ApiCallError && e.code === 'PSTACK_CFG_CONFLICT') {
      await load()
      setToast({ text: t('conflictHint'), tone: 'fail' })
      return true
    }
    return false
  }

  const save = async (): Promise<void> => {
    if (!data) return
    setBusy(true)
    try {
      const roles: Record<string, DraftEntry[]> = {}
      const keys = new Set([...Object.keys(data.doc.roles), ...Object.keys(draft)])
      for (const k of keys) roles[k] = draft[k] ?? []
      const saved = await apiPut<RolesPayload>('/roles', { expectedRevision: data.revision, budget: data.doc.budget, roles })
      setData(saved)
      setDraft(cloneEntries(saved.doc.roles))
      setToast({ text: t('saved'), tone: 'ok' })
    } catch (e) {
      if (!(await handleConflict(e))) setToast({ text: describeError(e), tone: 'fail' })
    } finally {
      setBusy(false)
    }
  }

  const changeBudget = async (budget: string): Promise<void> => {
    if (!data) return
    const keepDraft = dirty
    setBusy(true)
    try {
      const saved = await apiPost<RolesPayload>('/roles/budget', { budget, expectedRevision: data.revision })
      setData(saved)
      // 预算切换只改 budget；若存在未保存的角色草稿则保留，避免静默丢失编辑。
      if (!keepDraft) setDraft(cloneEntries(saved.doc.roles))
      setToast({ text: t('toastBudget', { budget }), tone: 'ok' })
    } catch (e) {
      if (!(await handleConflict(e))) setToast({ text: describeError(e), tone: 'fail' })
    } finally {
      setBusy(false)
    }
  }

  const reset = async (role?: string): Promise<void> => {
    setBusy(true)
    setConfirm(null)
    try {
      if (data) await apiPost<RolesPayload>('/roles/reset', { ...(role ? { role } : {}), expectedRevision: data.revision })
      await load()
      setToast({ text: role ? t('toastResetRole', { role }) : t('toastResetAll'), tone: 'ok' })
    } catch (e) {
      if (!(await handleConflict(e))) setToast({ text: describeError(e), tone: 'fail' })
    } finally {
      setBusy(false)
    }
  }

  if (loading && !data) return <Loading label={t('loading')} />
  if (!data)
    return (
      <ErrorBanner
        message={err}
        onRetry={() => {
          void load()
        }}
        retryLabel={t('retry')}
      />
    )
  const readOnly = data.readOnly
  const routes = catalog?.routes ?? []
  const panelMax = data.schema.panelMax ?? 5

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
        title={`${t('budget')}: ${data.doc.budget}`}
        extra={
          <div className="psp-row psp-row--wrap">
            {dirty && <Badge tone="warn">{t('draftUnsaved')}</Badge>}
            {readOnly && <Badge tone="warn">{t('rolesReadOnly')}</Badge>}
            <Button
              variant="subtle"
              onClick={() => {
                void load()
              }}
              busy={loading}
            >
              {t('refresh')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirm('all')} disabled={readOnly || busy}>
              {t('resetAll')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                void save()
              }}
              disabled={readOnly || !dirty || busy}
              busy={busy}
            >
              {t('save')}
            </Button>
          </div>
        }
      >
        <div className="psp-row psp-row--wrap psp-budget-row">
          {data.schema.budgets.map((b) => (
            <button
              key={b}
              type="button"
              className={`psp-chip${data.doc.budget === b ? ' psp-chip--active' : ''}`}
              disabled={readOnly || busy || data.doc.budget === b}
              onClick={() => {
                void changeBudget(b)
              }}
              title={t(b as 'large' | 'medium' | 'small')}
            >
              {t(b as 'large' | 'medium' | 'small')}
            </button>
          ))}
        </div>
        <p className="psp-muted">
          {t('roleMeta', { revision: data.revision.slice(0, 12), source: data.source, policy: data.resolved.policyMode })}
          {data.lastCorruption ? t('lastCorruption', { value: data.lastCorruption }) : ''}
          {data.resolved.defaultRoute
            ? t('hostDefaultRoute', { provider: data.resolved.defaultRoute.provider, model: data.resolved.defaultRoute.model })
            : ''}
          {!catalog?.ok ? t('catalogUnavailableHint') : ''}
        </p>
        {confirm === 'all' && (
          <div className="psp-confirm" role="alertdialog" aria-label={t('confirmResetAll')}>
            <span>{t('confirmResetAll')}</span>
            <Button
              variant="danger"
              onClick={() => {
                void reset()
              }}
            >
              {t('confirm')}
            </Button>
            <Button variant="subtle" onClick={() => setConfirm(null)}>
              {t('cancel')}
            </Button>
          </div>
        )}
      </Card>

      <div className="psp-roles">
        {data.resolved.roles.map((r) => {
          const entries = draft[r.role]
          const hasDraft = entries !== undefined
          const shown = hasDraft ? entries : []
          const problematic = r.problems.length > 0 && r.via === 'error'
          return (
            <Card
              key={r.role}
              className={`psp-role${problematic ? ' psp-role--error' : ''}`}
              title={r.role}
              extra={
                <div className="psp-row psp-row--wrap">
                  <Badge tone={r.panel ? 'info' : 'muted'}>{r.panel ? `panel ≤${panelMax}` : 'single'}</Badge>
                  {r.configured ? <Badge tone="ok">{t('rolesConfigured')}</Badge> : <Badge tone="muted">inherit-parent</Badge>}
                  {r.degraded && <Badge tone="warn">{t('degraded')}</Badge>}
                  {problematic && <Badge tone="fail">{r.problems[0]?.code}</Badge>}
                  {confirm === r.role ? (
                    <>
                      <Button
                        variant="danger"
                        onClick={() => {
                          void reset(r.role)
                        }}
                      >
                        {t('confirm')}
                      </Button>
                      <Button variant="subtle" onClick={() => setConfirm(null)}>
                        {t('cancel')}
                      </Button>
                    </>
                  ) : (
                    <Button variant="subtle" onClick={() => setConfirm(r.role)} disabled={readOnly || busy || !r.configured}>
                      {t('reset')}
                    </Button>
                  )}
                </div>
              }
            >
              <div className="psp-role__effective">
                <span className="psp-muted">{t('rolesModel')}:</span>
                {r.effective.length === 0 ? (
                  <span className="psp-muted">—</span>
                ) : (
                  r.effective.map((e, i) => (
                    <Badge key={`${e}-${i}`} tone={i === r.selectedIndex ? 'ok' : 'muted'}>
                      {i === r.selectedIndex ? '▶ ' : ''}
                      {e}
                    </Badge>
                  ))
                )}
                <span className="psp-muted">via {r.via}</span>
              </div>
              {r.problems.length > 0 && (
                <ul className="psp-problems">
                  {r.problems.map((p, i) => (
                    <li key={`${p.code}-${i}`}>
                      <Badge tone="warn">{p.code}</Badge> {p.message}
                      {p.hint ? ` — ${p.hint}` : ''}
                    </li>
                  ))}
                </ul>
              )}
              {!readOnly && (
                <div className="psp-entries">
                  {hasDraft && shown.length > 0 ? (
                    shown.map((e, i) => (
                      <RoleEntryRow
                        key={i}
                        entry={e}
                        index={i}
                        routes={routes}
                        canRemove={shown.length > 1}
                        disabled={busy}
                        t={t}
                        onChange={(next) =>
                          updateEntries(
                            r.role,
                            shown.map((x, j) => (j === i ? next : x)),
                          )
                        }
                        onRemove={() =>
                          updateEntries(
                            r.role,
                            shown.filter((_, j) => j !== i),
                          )
                        }
                      />
                    ))
                  ) : (
                    <div className="psp-muted psp-entry-empty">
                      {t('entryEmptyUnconfigured')} {shown.length === 0 && hasDraft ? t('entryEmptyDraft') : t('entryEmptyHint')}
                    </div>
                  )}
                  <div className="psp-row psp-row--wrap">
                    <Button
                      variant="subtle"
                      disabled={busy || (r.panel ? shown.length >= panelMax : shown.length >= 1)}
                      onClick={() => updateEntries(r.role, shown.length ? [...shown, 'inherit-parent'] : ['inherit-parent'])}
                    >
                      + {t('addEntry')}
                    </Button>
                    {!r.panel && shown.length > 1 && <span className="psp-muted">{t('singleRoleHint')}</span>}
                    {!hasDraft && (
                      <Button variant="subtle" disabled={busy} onClick={() => updateEntries(r.role, ['inherit-parent'])}>
                        {t('explicitConfig')}
                      </Button>
                    )}
                    {hasDraft && shown.length > 0 && (
                      <Button variant="subtle" disabled={busy} onClick={() => updateEntries(r.role, [])}>
                        {t('clearDraft')}
                      </Button>
                    )}
                  </div>
                  {shown.length > 0 && (
                    <div className="psp-muted psp-entry-preview">{t('previewSave', { entries: shown.map(entryLabel).join(' | ') })}</div>
                  )}
                </div>
              )}
            </Card>
          )
        })}
        {data.resolved.roles.length === 0 && <Empty text={t('noData')} />}
      </div>
    </div>
  )
}
