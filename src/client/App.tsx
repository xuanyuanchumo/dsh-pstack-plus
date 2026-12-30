import * as React from 'react'
import { useMemo, useRef, useState } from 'react'
import { createUiKit } from './ui'
import { detectLocale, makeT } from './i18n'
import { OverviewTab } from './tabs/OverviewTab'
import { RolesTab } from './tabs/RolesTab'
import { SkillsTab } from './tabs/SkillsTab'
import { DoctorTab } from './tabs/DoctorTab'
import { RepoTab } from './tabs/RepoTab'
import { ExternalLink, GitHubIcon } from './ExternalLink'
import { PROJECT_GITHUB_URL } from '../shared/constants'

type TabKey = 'overview' | 'roles' | 'skills' | 'doctor' | 'repo'

export function SidebarIcon(): JSX.Element {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6h16M4 12h10M4 18h7" />
      <circle cx="18" cy="15" r="3" />
      <path d="M18 12v-1M18 19v-1M15 15h-1M22 15h-1" />
    </svg>
  )
}

export function PanelApp({ onClose }: { onClose?: () => void } = {}): JSX.Element {
  const [tab, setTab] = useState<TabKey>('overview')
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const locale = useMemo(() => detectLocale(), [])
  const t = makeT(locale)
  const ui = useMemo(() => createUiKit(React as unknown as typeof import('react')), [])
  const tabs: Array<{ key: TabKey; label: string }> = [
    { key: 'overview', label: t('tabOverview') },
    { key: 'roles', label: t('tabRoles') },
    { key: 'skills', label: t('tabSkills') },
    { key: 'doctor', label: t('tabDoctor') },
    { key: 'repo', label: t('tabRepo') },
  ]
  // WAI-ARIA APG Tabs：左右循环、Home/End 跳转，选中与焦点同步移动（roving tabindex）。
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let target: number | null = null
    if (e.key === 'ArrowRight') target = index + 1
    else if (e.key === 'ArrowLeft') target = index - 1
    else if (e.key === 'Home') target = 0
    else if (e.key === 'End') target = tabs.length - 1
    if (target === null) return
    e.preventDefault()
    const next = (target + tabs.length) % tabs.length
    setTab(tabs[next]!.key)
    tabRefs.current[next]?.focus()
  }
  return (
    <div className="psp-root" lang={locale === 'en' ? 'en' : 'zh-CN'}>
      <header className="psp-header">
        <div className="psp-header__row">
          <div className="psp-header__brand">
            <span className="psp-logo" aria-hidden="true">
              P+
            </span>
            <div>
              <h1 className="psp-title">{t('title')}</h1>
              <p className="psp-subtitle">{t('subtitle')}</p>
            </div>
          </div>
          <div className="psp-header__actions">
            <ExternalLink href={PROJECT_GITHUB_URL} className="psp-icon-btn" ariaLabel={t('repoGithubLink')} title={t('repoGithubLink')}>
              <GitHubIcon />
            </ExternalLink>
            {onClose && (
              <button type="button" className="psp-icon-btn" onClick={onClose} aria-label={t('settingsClose')} title={t('settingsClose')}>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <nav className="psp-tabs" role="tablist" aria-label="pstack-plus">
          {tabs.map((x, idx) => (
            <button
              key={x.key}
              ref={(el) => {
                tabRefs.current[idx] = el
              }}
              type="button"
              role="tab"
              id={`psp-tab-${x.key}`}
              tabIndex={tab === x.key ? 0 : -1}
              aria-selected={tab === x.key}
              aria-controls={`psp-panel-${x.key}`}
              className={`psp-tab-btn${tab === x.key ? ' psp-tab-btn--active' : ''}`}
              onClick={() => setTab(x.key)}
              onKeyDown={(e) => onTabKeyDown(e, idx)}
            >
              {x.label}
            </button>
          ))}
        </nav>
      </header>
      <main className="psp-main" id={`psp-panel-${tab}`} role="tabpanel" aria-labelledby={`psp-tab-${tab}`} tabIndex={0}>
        {tab === 'overview' && <OverviewTab locale={locale} ui={ui} />}
        {tab === 'roles' && <RolesTab locale={locale} ui={ui} />}
        {tab === 'skills' && <SkillsTab locale={locale} ui={ui} />}
        {tab === 'doctor' && <DoctorTab locale={locale} ui={ui} />}
        {tab === 'repo' && <RepoTab locale={locale} ui={ui} />}
      </main>
    </div>
  )
}

/** 宿主 settings.section 入口（root scope，owner props 为 { close }）。 */
export function SettingsSection({ close }: { close?: () => void }): JSX.Element {
  return <PanelApp {...(typeof close === 'function' ? { onClose: close } : {})} />
}
