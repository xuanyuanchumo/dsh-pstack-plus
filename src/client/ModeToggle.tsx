/** 会话视图标题栏模式开关（conversation.session.header.actions）：按 sessionId 读取/切换 /api/pstack-plus/mode，完整清理在途请求。 */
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
  const postCtrl = useRef<AbortController | null>(null)
  const busyRef = useRef(false)
  currentSid.current = sessionId

  useEffect(() => {
    alive.current = true
    busyRef.current = false
    postCtrl.current?.abort()
    postCtrl.current = null
    setBusy(false)
    setErr(null)
    setMode(null)
    setAvailable(true)
    if (!sessionId)
      return () => {
        alive.current = false
        postCtrl.current?.abort()
        postCtrl.current = null
      }
    const ctrl = new AbortController()
    apiGet<WorkflowStatusPayload>(`/workflow?session_id=${encodeURIComponent(sessionId)}`, ctrl.signal)
      .then((data) => {
        if (ctrl.signal.aborted || !alive.current || currentSid.current !== sessionId) return
        setMode(data.state.mode)
        setAvailable(data.available)
      })
      .catch((e) => {
        if (!ctrl.signal.aborted && alive.current && currentSid.current === sessionId) setErr(describeError(e))
      })
    return () => {
      alive.current = false
      ctrl.abort()
      postCtrl.current?.abort()
      postCtrl.current = null
    }
  }, [sessionId])

  if (!sessionId) return null

  const toggle = async (): Promise<void> => {
    if (busyRef.current || mode === null || !available) return
    const sid = sessionId
    const next: 'on' | 'off' = mode === 'on' ? 'off' : 'on'
    const ctrl = new AbortController()
    busyRef.current = true
    setBusy(true)
    setErr(null)
    postCtrl.current?.abort()
    postCtrl.current = ctrl
    try {
      const data = await apiPost<ModePayload>('/mode', { sessionId: sid, mode: next }, ctrl.signal)
      if (!ctrl.signal.aborted && alive.current && currentSid.current === sid) setMode(data.mode)
    } catch (e) {
      if (!ctrl.signal.aborted && alive.current && currentSid.current === sid) setErr(describeError(e))
    } finally {
      // 只有当前会话的在途请求才能复位 busy；旧会话/旧代请求不得覆盖新会话状态。
      if (postCtrl.current === ctrl) {
        postCtrl.current = null
        if (alive.current && currentSid.current === sid) {
          busyRef.current = false
          setBusy(false)
        }
      }
    }
  }

  const on = mode === 'on'
  const label = err ? t('modeFailed') : mode === null ? t('modeLoading') : on ? t('modeOnShort') : t('modeOffShort')
  const title = err
    ? `${t('modeFailed')}: ${err}`
    : !available
      ? t('modeUnavailable')
      : mode === null
        ? t('modeLoading')
        : on
          ? t('modeToggleOn')
          : t('modeToggleOff')
  const separator = locale === 'en' ? ': ' : '：'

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
        aria-label={`${t('modeChip')}${separator}${label}`}
        aria-busy={busy ? 'true' : undefined}
        title={title}
      >
        <span className="psp-mode-chip__switch" aria-hidden="true">
          <span className="psp-mode-chip__thumb" />
        </span>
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
