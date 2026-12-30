/** 通用展示组件：卡片/徽标/按钮/提示条/加载占位（全部 React 转义渲染，无 innerHTML）。 */
import type { ReactNode } from 'react'

type ReactLike = typeof import('react')
interface ButtonProps {
  onClick?: () => void
  children: ReactNode
  variant?: 'primary' | 'ghost' | 'danger' | 'subtle'
  disabled?: boolean
  busy?: boolean
  type?: 'button'
  title?: string
  ariaLabel?: string
  innerRef?: (el: HTMLButtonElement | null) => void
}
// 组件通过闭包注入 React 实例（宿主提供 require('react')），避免打包重复 React
export interface UiKit {
  Card(props: { title?: string; extra?: ReactNode; children: ReactNode; className?: string }): JSX.Element
  Badge(props: { tone: 'ok' | 'warn' | 'fail' | 'info' | 'muted'; children: ReactNode; title?: string }): JSX.Element
  Button(props: ButtonProps): JSX.Element
  ErrorBanner(props: { message: string | null; onRetry?: () => void; retryLabel?: string }): JSX.Element | null
  Loading(props: { label: string }): JSX.Element
  Empty(props: { text: string }): JSX.Element
  Toast(props: { text: string | null; tone?: 'ok' | 'fail' | 'info'; onClose?: () => void; closeLabel?: string }): JSX.Element | null
}

export function createUiKit(React: ReactLike): UiKit {
  if (!React || typeof React.createElement !== 'function') throw new TypeError('createUiKit requires a React instance')
  function Card({
    title,
    extra,
    children,
    className,
  }: {
    title?: string
    extra?: ReactNode
    children: ReactNode
    className?: string
  }): JSX.Element {
    return (
      <section className={`psp-card${className ? ` ${className}` : ''}`}>
        {(title || extra) && (
          <header className="psp-card__head">
            {title && <h3 className="psp-card__title">{title}</h3>}
            {extra && <div className="psp-card__extra">{extra}</div>}
          </header>
        )}
        <div className="psp-card__body">{children}</div>
      </section>
    )
  }

  function Badge({
    tone,
    children,
    title,
  }: {
    tone: 'ok' | 'warn' | 'fail' | 'info' | 'muted'
    children: ReactNode
    title?: string
  }): JSX.Element {
    return (
      <span className={`psp-badge psp-badge--${tone}`} title={title}>
        {children}
      </span>
    )
  }

  function Button({ onClick, children, variant = 'ghost', disabled, busy, title, ariaLabel, innerRef }: ButtonProps): JSX.Element {
    return (
      <button
        ref={innerRef}
        type="button"
        className={`psp-btn psp-btn--${variant}`}
        onClick={onClick}
        disabled={disabled || busy}
        title={title}
        aria-label={ariaLabel}
        aria-busy={busy ? 'true' : undefined}
      >
        {busy && <span className="psp-spinner psp-spinner--sm" aria-hidden="true" />}
        {children}
      </button>
    )
  }

  function ErrorBanner({
    message,
    onRetry,
    retryLabel,
  }: {
    message: string | null
    onRetry?: () => void
    retryLabel?: string
  }): JSX.Element | null {
    if (!message) return null
    return (
      <div className="psp-banner psp-banner--error" role="alert">
        <span className="psp-banner__text">{message}</span>
        {onRetry && onRetry_button(onRetry, retryLabel)}
      </div>
    )
  }

  function onRetry_button(onRetry: () => void, retryLabel?: string): JSX.Element {
    return (
      <button type="button" className="psp-btn psp-btn--ghost psp-btn--sm" onClick={onRetry}>
        {retryLabel ?? 'Retry'}
      </button>
    )
  }

  function Loading({ label }: { label: string }): JSX.Element {
    return (
      <div className="psp-loading" role="status" aria-live="polite">
        <span className="psp-spinner" aria-hidden="true" />
        <span>{label}</span>
      </div>
    )
  }

  function Empty({ text }: { text: string }): JSX.Element {
    return <div className="psp-empty">{text}</div>
  }

  function Toast({
    text,
    tone = 'info',
    onClose,
    closeLabel,
  }: {
    text: string | null
    tone?: 'ok' | 'fail' | 'info'
    onClose?: () => void
    closeLabel?: string
  }): JSX.Element | null {
    if (!text) return null
    return (
      <div className={`psp-toast psp-toast--${tone}`} role="status" aria-live="polite">
        <span>{text}</span>
        {onClose && (
          <button type="button" className="psp-toast__close" onClick={onClose} aria-label={closeLabel ?? 'close'}>
            ×
          </button>
        )}
      </div>
    )
  }

  return { Card, Badge, Button, ErrorBanner, Loading, Empty, Toast }
}
