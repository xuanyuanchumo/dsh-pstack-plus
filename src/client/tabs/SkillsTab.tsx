import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, describeError } from '../api'
import { filterSkills } from '../../shared/skill-filter'
import type { SkillDetail, SkillsPayload } from '../types'
import { makeT, type Locale } from '../i18n'
import { createUiKit } from '../ui'

export function SkillsTab(props: { locale: Locale; ui: ReturnType<typeof createUiKit> }): JSX.Element {
  const { ui, locale } = props
  const t = makeT(locale)
  const { Card, Badge, Button, ErrorBanner, Loading, Empty } = ui
  const [data, setData] = useState<SkillsPayload | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [modelOnly, setModelOnly] = useState(false)
  const [selected, setSelected] = useState<SkillDetail | null>(null)
  const [activeName, setActiveName] = useState<string | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [detailErr, setDetailErr] = useState<string | null>(null)
  const detailSeq = useRef(0)
  const detailCtrl = useRef<AbortController | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setErr(null)
    try {
      setData(await apiGet<SkillsPayload>('/skills'))
    } catch (e) {
      setErr(describeError(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 卸载时取消在途详情请求；每次打开/关闭递增序号，避免慢响应覆盖后选技能。
  useEffect(
    () => () => {
      detailSeq.current++
      detailCtrl.current?.abort()
    },
    [],
  )

  const detailOpen = detailBusy || selected !== null || detailErr !== null
  useEffect(() => {
    if (detailOpen) closeBtnRef.current?.focus()
  }, [detailOpen])

  const filtered = useMemo(() => filterSkills(data?.skills ?? [], query, modelOnly), [data, query, modelOnly])

  const closeDetail = (): void => {
    detailSeq.current++
    detailCtrl.current?.abort()
    setSelected(null)
    setDetailErr(null)
    setDetailBusy(false)
    setActiveName(null)
    triggerRef.current?.focus()
  }

  const openDetail = async (name: string, trigger: HTMLButtonElement | null): Promise<void> => {
    detailCtrl.current?.abort()
    const ctrl = new AbortController()
    detailCtrl.current = ctrl
    triggerRef.current = trigger
    const seq = ++detailSeq.current
    setActiveName(name)
    setDetailBusy(true)
    setDetailErr(null)
    setSelected(null)
    try {
      const detail = await apiGet<SkillDetail>(`/skills/${encodeURIComponent(name)}`, ctrl.signal)
      if (seq !== detailSeq.current || ctrl.signal.aborted) return
      setSelected(detail)
    } catch (e) {
      if (seq !== detailSeq.current || ctrl.signal.aborted) return
      setDetailErr(describeError(e))
    } finally {
      if (seq === detailSeq.current) setDetailBusy(false)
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
      <Card
        title={`${t('skillsTitle')} (${t('skillsCount', { shown: filtered.length, total: data?.skills.length ?? 0 })})`}
        extra={
          <div className="psp-row psp-row--wrap">
            <Badge tone={data?.enabled ? 'ok' : 'muted'}>{data?.enabled ? t('enabled') : t('disabled')}</Badge>
            <Badge tone="info">compiled {data?.compiledHash.slice(0, 12) || '—'}</Badge>
            <Button
              variant="subtle"
              onClick={() => {
                void load()
              }}
              busy={loading}
            >
              {t('refresh')}
            </Button>
          </div>
        }
      >
        {data?.error && (
          <ErrorBanner
            message={`manifest：${data.error}`}
            onRetry={() => {
              void load()
            }}
            retryLabel={t('retry')}
          />
        )}
        <div className="psp-toolbar">
          <input
            className="psp-input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('skillsSearch')}
            aria-label={t('skillsSearch')}
          />
          <label className="psp-switch">
            <input type="checkbox" checked={modelOnly} onChange={(e) => setModelOnly(e.target.checked)} />
            <span>{t('skillsModelOnly')}</span>
          </label>
        </div>
        <div className="psp-sr-only" role="status" aria-live="polite">
          {t('skillsCount', { shown: filtered.length, total: data?.skills.length ?? 0 })}
        </div>
        {filtered.length === 0 ? (
          <Empty text={t('empty')} />
        ) : (
          <ul className="psp-skill-list">
            {filtered.map((s) => (
              <li key={s.name}>
                <button
                  type="button"
                  className={`psp-skill${activeName === s.name ? ' psp-skill--active' : ''}`}
                  onClick={(e) => {
                    void openDetail(s.name, e.currentTarget)
                  }}
                >
                  <div className="psp-skill__top">
                    <strong className="psp-skill__name">{s.name}</strong>
                    <span className="psp-row psp-row--wrap">
                      <Badge tone="muted">{s.category}</Badge>
                      {s.modelInvocable && <Badge tone="ok">model</Badge>}
                      {s.userInvocable && <Badge tone="info">user</Badge>}
                      {s.hasScripts && <Badge tone="warn">scripts</Badge>}
                      {!s.available && <Badge tone="fail">{t('skillUnavailable')}</Badge>}
                    </span>
                  </div>
                  <p className="psp-skill__desc">{s.description}</p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {(detailBusy || selected || detailErr) && (
        <Card
          title={selected ? t('skillTitle', { name: selected.name }) : activeName ? t('skillTitle', { name: activeName }) : t('loading')}
          extra={
            <Button
              variant="subtle"
              onClick={closeDetail}
              innerRef={(el) => {
                closeBtnRef.current = el
              }}
            >
              {t('close')}
            </Button>
          }
        >
          {detailBusy && <Loading label={t('loading')} />}
          {detailErr && <ErrorBanner message={detailErr} />}
          {selected && (
            <>
              <p className="psp-muted">{selected.description}</p>
              {selected.path && <p className="psp-muted psp-mono psp-break">{t('skillEntry', { path: selected.path })}</p>}
              <pre className="psp-pre" tabIndex={0}>
                {selected.content}
              </pre>
            </>
          )}
        </Card>
      )}
    </div>
  )
}
