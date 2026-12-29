import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))

test('GitHub/git install contract: prepare plan, publish files and Release scripts', () => {
  const pkg = readJson('package.json')
  const manifest = readJson('dsh-plugin.json')
  assert.equal(pkg.version, manifest.version)
  assert.equal(pkg.scripts.prepare, 'node scripts/prepare-git-install.mjs')
  assert.ok(pkg.files.includes('dist'))
  assert.ok(pkg.files.includes('skills/dist'))
  assert.ok(pkg.files.includes('dsh-plugin.json'))
  assert.ok(pkg.files.includes('cordis.patch.yml'))
  assert.ok(pkg.scripts['pack:release'])
  assert.ok(pkg.scripts['host:github'])
  assert.ok(pkg.repository.url.includes('github.com/xuanyuanchumo/dsh-pstack-plus'))
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'prepare-git-install.mjs'), '--plan'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const plan = JSON.parse(r.stdout)
  assert.deepEqual(plan.steps, ['skills', 'host', 'client'])
  assert.ok(plan.outputs.includes('dist/host/index.js'))
  assert.ok(plan.outputs.includes('dist/client.js'))
  assert.ok(plan.outputs.includes('skills/dist/manifest.json'))
  // 计划中列出的脚本/依赖路径必须存在（开发树完整性）
  assert.ok(existsSync(join(ROOT, 'scripts', 'build-skills.mjs')))
  assert.ok(existsSync(join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')))
  assert.ok(existsSync(join(ROOT, 'node_modules', 'vite-plus', 'bin', 'vp')))
})

test('GitHub install docs and host-smoke flags stay discoverable', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const repoUrl = 'https://github.com/xuanyuanchumo/dsh-pstack-plus'
  assert.ok(readme.includes(repoUrl))
  assert.ok(readme.includes('releases/latest/download/dsh-pstack-plus.tgz'))
  assert.ok(readme.includes('github:xuanyuanchumo/dsh-pstack-plus#'))
  assert.ok(readme.includes('allowBuilds'))
  const smoke = readFileSync(join(ROOT, 'scripts', 'host-smoke.mjs'), 'utf8')
  assert.ok(smoke.includes("'--install'"))
  assert.ok(smoke.includes("'--allow-build'"))
})
