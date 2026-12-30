import * as React from 'react'
import type { CatalogRoute, RouteRef } from '../types'
import type { TFunc } from '../i18n'

export type DraftEntry = 'inherit-parent' | 'auto' | RouteRef

export function entryMode(e: DraftEntry): 'inherit' | 'auto' | 'custom' {
  if (e === 'inherit-parent') return 'inherit'
  if (e === 'auto') return 'auto'
  return 'custom'
}

export function entryLabel(e: DraftEntry): string {
  if (e === 'inherit-parent') return 'inherit-parent'
  if (e === 'auto') return 'auto'
  return `${e.provider}/${e.model}${e.effort ? ` @${e.effort}` : ''}`
}

export function entryFromRoute(r: CatalogRoute): DraftEntry {
  return r.defaultEffort ? { provider: r.provider, model: r.model, effort: r.defaultEffort } : { provider: r.provider, model: r.model }
}

/** 单条角色路由编辑器：模式切换（继承/auto/指定路由）+ 路由下拉 + effort 下拉 + 移除。 */
export function RoleEntryRow(props: {
  entry: DraftEntry
  index: number
  routes: CatalogRoute[]
  canRemove: boolean
  disabled?: boolean
  t: TFunc
  onChange: (next: DraftEntry) => void
  onRemove: () => void
}): JSX.Element {
  const { entry, index, routes, canRemove, disabled, t, onChange, onRemove } = props
  const mode = entryMode(entry)
  const allowed = routes.filter((r) => r.policyAllowed)
  const routeKey = mode === 'custom' ? `${(entry as RouteRef).provider}/${(entry as RouteRef).model}` : ''
  // 当前路由始终纳入候选：不受 200 条展示上限/临时策略不可用影响，保证 effort 可编辑且不显示“不可用”误导。
  const current = routes.find((r) => `${r.provider}/${r.model}` === routeKey)
  const options = allowed.slice(0, 200)
  if (current && !options.includes(current)) options.unshift(current)

  const changeMode = (next: 'inherit' | 'auto' | 'custom'): void => {
    if (next === 'inherit') onChange('inherit-parent')
    else if (next === 'auto') onChange('auto')
    else if (options.length) onChange(entryFromRoute(options[0]))
  }

  const changeRoute = (key: string): void => {
    const r = options.find((x) => `${x.provider}/${x.model}` === key)
    if (r) onChange(entryFromRoute(r))
  }

  const changeEffort = (effort: string): void => {
    if (mode !== 'custom') return
    const e = entry as RouteRef
    if (effort === '') onChange({ provider: e.provider, model: e.model })
    else onChange({ provider: e.provider, model: e.model, effort })
  }

  return (
    <div className="psp-entry" data-index={index}>
      <select
        className="psp-select psp-entry__mode"
        aria-label={t('entryModeLabel', { index: index + 1 })}
        value={mode}
        disabled={disabled}
        onChange={(ev) => changeMode(ev.target.value as 'inherit' | 'auto' | 'custom')}
      >
        <option value="inherit">inherit-parent</option>
        <option value="auto">auto</option>
        <option value="custom" disabled={!options.length}>
          {t('custom')}
        </option>
      </select>
      {mode === 'custom' && (
        <>
          <select
            className="psp-select psp-entry__route"
            aria-label={t('entryRouteLabel', { index: index + 1 })}
            value={routeKey}
            disabled={disabled}
            onChange={(ev) => changeRoute(ev.target.value)}
          >
            {!current && routeKey && <option value={routeKey}>{`${routeKey}${t('entryRouteUnavailable')}`}</option>}
            {options.map((r) => (
              <option key={`${r.provider}/${r.model}`} value={`${r.provider}/${r.model}`}>
                {r.provider}/{r.model}
                {r.vendor ? ` · ${r.vendor}` : ''}
                {r.isDefault ? ' ★' : ''}
              </option>
            ))}
          </select>
          <select
            className="psp-select psp-entry__effort"
            aria-label={t('entryEffortLabel', { index: index + 1 })}
            value={(entry as RouteRef).effort ?? ''}
            disabled={disabled || !current}
            onChange={(ev) => changeEffort(ev.target.value)}
          >
            <option value="">{t('entryEffortDefault')}</option>
            {(current?.efforts ?? []).map((ef) => (
              <option key={ef} value={ef}>
                {ef}
              </option>
            ))}
          </select>
        </>
      )}
      {canRemove && !disabled && (
        <button
          type="button"
          className="psp-btn psp-btn--subtle psp-btn--sm"
          onClick={onRemove}
          aria-label={t('entryRemoveLabel', { index: index + 1 })}
        >
          ×
        </button>
      )}
    </div>
  )
}
