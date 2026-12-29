/** 输入区工作流模式芯片（conversation.input.left）：按 sessionId 读取/切换 /api/pstack-plus/mode，自动清理请求与状态。 */
import * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { apiGet, apiPost, describeError } from './api'
import { detectLocale, makeT } from './i18n'

interface WorkflowStatusPayload {
  available: boolean
  sessionId: string
  state: { mode: 'on' | 'off'; remindersUsed: number }
}

interface ModePayload {
  sessionId: string
  mode: 'on' | 'off'
}

export interface ModeToggleProps {
  sessionId?: string
}

export function ModeToggle({ sessionId }: ModeToggleProps): JSX.Element | null {
  const locale = useMemo(() => detectLocale(), [])
  const t = makeT(locale)
  const [mode, setMode] = useState<'on' | 'off' | null>(null)
  const [available, setAvailable] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const alive = useRef(true)
  const currentSid = useRef(sessionId)
  currentSid.current = sessionId

  useEffect(() => {
    alive.current = true
    setErr(null)
    setMode(null)
    setAvailable(true)
    if (!sessionId)
      return () => {
        alive.current = false
      }
    const ctrl = new AbortController()
    apiGet<WorkflowStatusPayload>(`/workflow?session_id=${encodeURIComponent(sessionId)}`, ctrl.signal)
      .then((data) => {
        if (!alive.current || currentSid.current !== sessionId) return
        setMode(data.state.mode)
        setAvailable(data.available)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted && alive.current && currentSid.current === sessionId) setErr(describeError(e))
      })
    return () => {
      alive.current = false
      ctrl.abort()
    }
  }, [sessionId])

  if (!sessionId) return null

  const toggle = async (): Promise<void> => {
    if (busy || mode === null || !available) return
    const sid = sessionId
    const next: 'on' | 'off' = mode === 'on' ? 'off' : 'on'
    setBusy(true)
    setErr(null)
    try {
      const data = await apiPost<ModePayload>('/mode', { sessionId: sid, mode: next })
      if (alive.current && currentSid.current === sid) setMode(data.mode)
    } catch (e) {
      if (alive.current && currentSid.current === sid) setErr(describeError(e))
    } finally {
      if (alive.current && currentSid.current === sid) setBusy(false)
    }
  }

  const on = mode === 'on'
  const label = mode === null ? t('modeLoading') : on ? t('modeOnShort') : t('modeOffShort')
  const title = err
    ? `${t('modeFailed')}: ${err}`
    : !available
      ? t('modeUnavailable')
      : mode === null
        ? t('modeLoading')
        : on
          ? t('modeToggleOn')
          : t('modeToggleOff')

  return (
    <span className="psp-mode-wrap">
      <button
        type="button"
        className={`psp-mode-chip${on ? ' psp-mode-chip--on' : ''}${busy ? ' psp-mode-chip--busy' : ''}`}
        onClick={() => {
          void toggle()
        }}
        disabled={busy || mode === null || !available}
        aria-pressed={mode === null ? undefined : on}
        aria-label={`${t('modeChip')}：${label}`}
        aria-busy={busy ? 'true' : undefined}
        title={title}
      >
        <span className="psp-mode-chip__dot" aria-hidden="true" />
        <span className="psp-mode-chip__label">{t('modeChip')}</span>
        <span className="psp-mode-chip__state">{label}</span>
      </button>
      {err && (
        <span className="psp-mode-chip__err" role="alert" title={err}>
          {t('modeFailed')}
        </span>
      )}
    </span>
  )
}
