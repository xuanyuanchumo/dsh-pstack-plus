import * as React from 'react'
import {
  PLUGIN_ID,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  PROJECT_GITHUB_URL,
  PROJECT_ISSUES_URL,
  PROJECT_LATEST_TARBALL_URL,
  PROJECT_LICENSE,
  PROJECT_OWNER,
  PROJECT_OWNER_URL,
  PROJECT_RELEASES_URL,
  UPSTREAM_META,
} from '../../shared/constants'
import { makeT, type Locale } from '../i18n'
import { createUiKit } from '../ui'
import { ExternalLink, GitHubIcon } from '../ExternalLink'

/** 仓库信息页：静态公开元数据 + 安全外链入口，不发任何网络请求。 */
export function RepoTab(props: { locale: Locale; ui: ReturnType<typeof createUiKit> }): JSX.Element {
  const { ui, locale } = props
  const t = makeT(locale)
  const { Card, Badge } = ui
  const repoSlug = `${PROJECT_OWNER}/${PLUGIN_ID}`
  const readmeUrl = `${PROJECT_GITHUB_URL}#readme`
  const docsUrl = `${PROJECT_GITHUB_URL}/tree/main/docs`
  const changelogUrl = `${PROJECT_GITHUB_URL}/blob/main/CHANGELOG.md`

  const links: Array<{ label: string; href: string; hint: string }> = [
    { label: t('repoLinkRepository'), href: PROJECT_GITHUB_URL, hint: repoSlug },
    { label: t('repoLinkReleases'), href: PROJECT_RELEASES_URL, hint: `v${PLUGIN_VERSION}` },
    { label: t('repoLinkIssues'), href: PROJECT_ISSUES_URL, hint: t('repoLinkIssuesHint') },
    { label: t('repoLinkOwner'), href: PROJECT_OWNER_URL, hint: `@${PROJECT_OWNER}` },
    { label: t('repoLinkReadme'), href: readmeUrl, hint: 'README.md' },
    { label: t('repoLinkChangelog'), href: changelogUrl, hint: 'CHANGELOG.md' },
    { label: t('repoLinkRoadmap'), href: docsUrl, hint: 'docs/' },
  ]

  const installOptions: Array<{ label: string; command: string; hint: string }> = [
    {
      label: t('repoInstallCliLabel'),
      command: `dsh plugin --profile desktop add ${PROJECT_LATEST_TARBALL_URL}`,
      hint: t('repoInstallTarballHint'),
    },
    {
      label: t('repoInstallSourceLabel'),
      command: `dsh plugin --profile desktop add github:${repoSlug}#v${PLUGIN_VERSION}`,
      hint: t('repoInstallSourceHint'),
    },
  ]
  const updateCommands = {
    tarball: `dsh plugin --profile desktop add ${PROJECT_LATEST_TARBALL_URL}`,
    config: `- id: plugin-manager\n  name: "@deepseek-ai/dsh-plugin-manager"\n  config:\n    githubConnectionTimeoutMs: 20000`,
    gitRewrite: [
      `git config --global url."ssh://git@ssh.github.com:443/${repoSlug}.git".insteadOf "https://github.com/${repoSlug}.git"`,
      `git config --global --add url."ssh://git@ssh.github.com:443/${repoSlug}.git".insteadOf "https://github.com/${repoSlug}"`,
    ].join('\n'),
    diagnose: 'node scripts/github-update-doctor.mjs --profile desktop',
  }

  return (
    <div className="psp-tab psp-repo">
      <Card title={t('repoTitle')} extra={<Badge tone="info">{PROJECT_LICENSE}</Badge>}>
        <div className="psp-repo-hero">
          <div className="psp-repo-hero__text">
            <p className="psp-repo-slug">
              <GitHubIcon />
              <span className="psp-mono">{repoSlug}</span>
            </p>
            <p className="psp-muted">{t('repoIntro')}</p>
          </div>
          <ExternalLink href={PROJECT_GITHUB_URL} className="psp-btn psp-btn--primary" ariaLabel={t('repoOpenRepo')}>
            {t('repoOpenRepo')} ↗
          </ExternalLink>
        </div>
        <dl className="psp-dl">
          <dt>{t('repoFieldRepository')}</dt>
          <dd>
            <ExternalLink href={PROJECT_GITHUB_URL} className="psp-link">
              github.com/{repoSlug}
            </ExternalLink>
          </dd>
          <dt>{t('repoFieldOwner')}</dt>
          <dd>
            <ExternalLink href={PROJECT_OWNER_URL} className="psp-link">
              @{PROJECT_OWNER}
            </ExternalLink>
          </dd>
          <dt>{t('repoFieldVersion')}</dt>
          <dd>
            {PLUGIN_NAME} v{PLUGIN_VERSION} · {t('repoFieldLicense')}: {PROJECT_LICENSE}
          </dd>
          <dt>{t('repoFieldUpstream')}</dt>
          <dd>
            pstack v{UPSTREAM_META.version} · {UPSTREAM_META.commit.slice(0, 7)} ·{' '}
            <ExternalLink href={UPSTREAM_META.repo} className="psp-link">
              backnotprop/pstack
            </ExternalLink>
          </dd>
        </dl>
      </Card>

      <Card title={t('repoInstallTitle')}>
        <p className="psp-muted">{t('repoInstallIntro')}</p>
        {installOptions.map((opt) => (
          <div className="psp-install-step" key={opt.label}>
            <div className="psp-install-step__label">{opt.label}</div>
            <code className="psp-install-cmd">{opt.command}</code>
            <p className="psp-muted">{opt.hint}</p>
          </div>
        ))}
        <p className="psp-muted">{t('repoInstallDesktopHint')}</p>
      </Card>

      <Card title={t('repoUpdateTitle')}>
        <p className="psp-muted">{t('repoUpdateIntro')}</p>
        <div className="psp-install-step">
          <div className="psp-install-step__label">{t('repoUpdateCommandLabel')}</div>
          <code className="psp-install-cmd">{updateCommands.tarball}</code>
          <p className="psp-muted">{t('repoUpdateCommandHint')}</p>
        </div>
        <div className="psp-install-step">
          <div className="psp-install-step__label">{t('repoUpdateConfigLabel')}</div>
          <p className="psp-muted">{t('repoUpdateConfigHint')}</p>
          <code className="psp-install-cmd psp-install-cmd--block">{updateCommands.config}</code>
          <p className="psp-muted">{t('repoUpdateGitHint')}</p>
          <code className="psp-install-cmd psp-install-cmd--block">{updateCommands.gitRewrite}</code>
          <p className="psp-muted">{t('repoUpdateDiagnoseHint')}</p>
          <code className="psp-install-cmd">{updateCommands.diagnose}</code>
          <p className="psp-muted">{t('repoUpdateDocHint')}</p>
        </div>
      </Card>

      <div className="psp-grid psp-grid--2">
        <Card title={t('repoLinksTitle')}>
          <ul className="psp-repo-links">
            {links.map((l) => (
              <li key={l.href}>
                <ExternalLink href={l.href} className="psp-repo-link" ariaLabel={`${l.label} (${t('repoExternalHint')})`}>
                  <span>{l.label}</span>
                  <span className="psp-muted psp-mono psp-repo-link__hint">{l.hint}</span>
                  <span aria-hidden="true">↗</span>
                </ExternalLink>
              </li>
            ))}
          </ul>
        </Card>
        <Card title={t('repoAboutTitle')}>
          <p>{t('repoAboutBody')}</p>
          <p className="psp-muted">{t('repoAboutSecurity')}</p>
          <p className="psp-muted">{t('repoAboutStatic')}</p>
        </Card>
      </div>
    </div>
  )
}
