import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findInvalidAllowBuilds, hasRepoRewrite, parseGithubTimeoutMs, parseUrlRewrites } from '../scripts/github-update-doctor.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'github-update-doctor.mjs')

test('github-update-doctor 解析 plugin-manager 超时配置', () => {
  const patch = [
    '- id: other',
    '  config:',
    '    githubConnectionTimeoutMs: 9999',
    '- id: plugin-manager',
    '  name: "@deepseek-ai/dsh-plugin-manager"',
    '  config:',
    '    githubConnectionTimeoutMs: 20000',
    '- id: tail',
  ].join('\n')
  assert.equal(parseGithubTimeoutMs(patch), 20000)
  assert.equal(parseGithubTimeoutMs('- id: plugin-manager\n  config:\n    # githubConnectionTimeoutMs: 1\n'), null)
  assert.equal(parseGithubTimeoutMs(''), null)
})

test('github-update-doctor 检出 allowBuilds 非布尔占位符', () => {
  const ws = [
    'packages:',
    '  - .',
    'allowBuilds:',
    '  cloudflared: true',
    '  "dsh-pstack-plus@https://codeload.github.com/x/o/tar.gz/abc": true',
    '  dsh-pstack-plus@https://codeload.github.com/x/o/tar.gz/def: set this to true or false',
  ].join('\n')
  const invalid = findInvalidAllowBuilds(ws)
  assert.equal(invalid.length, 1)
  assert.equal(invalid[0].line, 6)
  assert.equal(invalid[0].key, 'dsh-pstack-plus@https://codeload.github.com/x/o/tar.gz/def')
  assert.equal(invalid[0].value, 'set this to true or false')
  assert.deepEqual(findInvalidAllowBuilds('allowBuilds:\n  a: true\n  b: false\n'), [])
})

test('github-update-doctor 识别仓库 URL 的 insteadOf 重写', () => {
  const raw = [
    'url.ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git.insteadof https://github.com/xuanyuanchumo/dsh-pstack-plus',
    'url.ssh://git@ssh.github.com:443/other.git.insteadof https://github.com/other/repo.git',
  ].join('\n')
  const rewrites = parseUrlRewrites(raw)
  assert.equal(rewrites.length, 2)
  assert.equal(hasRepoRewrite(rewrites, 'https://github.com/xuanyuanchumo/dsh-pstack-plus'), true)
  assert.equal(hasRepoRewrite(rewrites, 'https://github.com/xuanyuanchumo/dsh-pstack-plus.git'), true)
  assert.equal(hasRepoRewrite(rewrites, 'https://github.com/xuanyuanchumo/dsh-pstack-plus-extra'), false)
})

test('github-update-doctor 离线 CLI 读取 profile 并区分清理/占位符状态', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'psp-update-doctor-'))
  try {
    const profile = join(tmp, 'profiles', 'desktop')
    mkdirSync(join(profile, 'node_modules', 'dsh-pstack-plus'), { recursive: true })
    writeFileSync(
      join(profile, 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-pstack-plus': 'github:xuanyuanchumo/dsh-pstack-plus' } }),
    )
    writeFileSync(join(profile, 'node_modules', 'dsh-pstack-plus', 'package.json'), JSON.stringify({ version: '0.8.0' }))
    writeFileSync(
      join(profile, 'cordis.patch.yml'),
      '- id: plugin-manager\n  name: "@deepseek-ai/dsh-plugin-manager"\n  config:\n    githubConnectionTimeoutMs: 20000\n',
    )
    writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nallowBuilds:\n  dsh-pstack-plus: true\n')
    const run = () =>
      spawnSync(process.execPath, [SCRIPT, '--dsh-home', tmp, '--profile', 'desktop', '--offline', '--json'], {
        encoding: 'utf8',
      })
    const good = run()
    assert.equal(good.status, 0, good.stderr)
    const report = JSON.parse(good.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.timeout.effectiveMs, 20000)
    assert.equal(report.timeout.source, 'cordis.patch.yml')
    assert.equal(report.installed.version, '0.8.0')
    assert.equal(report.installed.present, true)
    assert.equal(report.installed.dependencySpec, 'github:xuanyuanchumo/dsh-pstack-plus')
    assert.deepEqual(report.allowBuilds.invalid, [])

    const emptyProfile = join(tmp, 'profiles', 'empty')
    mkdirSync(emptyProfile, { recursive: true })
    const empty = spawnSync(process.execPath, [SCRIPT, '--dsh-home', tmp, '--profile', 'empty', '--offline', '--json'], {
      encoding: 'utf8',
    })
    assert.equal(empty.status, 1)
    assert.equal(JSON.parse(empty.stdout).installed.present, false)

    writeFileSync(
      join(profile, 'pnpm-workspace.yaml'),
      'packages:\n  - .\nallowBuilds:\n  dsh-pstack-plus@https://codeload.github.com/x/o/tar.gz/abc: set this to true or false\n',
    )
    const bad = run()
    assert.equal(bad.status, 1)
    const badReport = JSON.parse(bad.stdout)
    assert.equal(badReport.ok, false)
    assert.equal(badReport.allowBuilds.invalid.length, 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
