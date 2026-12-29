#!/usr/bin/env node
/** 安装完整性门禁：包/manifest/构建产物/技能清单/入口契约一致，无悬空 exports/files。 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []
const warnings = []
const ok = (cond, msg) => {
  if (!cond) errors.push(msg)
}
const readJson = (rel) => {
  try {
    return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))
  } catch (e) {
    errors.push(`JSON 解析失败 ${rel}: ${e.message}`)
    return null
  }
}

const pkg = readJson('package.json')
const manifest = readJson('dsh-plugin.json')
const skillsManifest = readJson('skills/dist/manifest.json')

if (pkg && manifest) {
  ok(pkg.name === 'dsh-pstack-plus', 'package.name 必须为 dsh-pstack-plus')
  ok(manifest.id === pkg.name, 'dsh-plugin.json id 与 package.name 不一致')
  ok(manifest.version === pkg.version, `版本不一致 package=${pkg.version} manifest=${manifest.version}`)
  ok(manifest.manifestVersion === '0.15', 'manifestVersion 应为 0.15（与宿主 0.3.x 对齐）')
  const constantsFile = join(ROOT, 'src', 'shared', 'constants.ts')
  if (existsSync(constantsFile)) {
    const m = /PLUGIN_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(constantsFile, 'utf8'))
    ok(m?.[1] === pkg.version, `源码版本漂移 src/shared/constants.ts=${m?.[1]} package=${pkg.version}`)
  }
  ok(pkg.license === 'MIT' && manifest.license === 'MIT', 'license 应为 MIT')
  ok(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'package.dsh.bundle.patch 缺失')
  ok(pkg.dsh?.client?.platform === 'web', 'package.dsh.client.platform 应为 web')
  ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.length > 0, 'package.dsh.client.inject 不能为空')
  const entries = [
    ['main', pkg.main],
    ['exports["."]', pkg.exports?.['.']?.default],
    ['exports["./client"]', pkg.exports?.['./client']?.default],
    ['manifest.host.entry', manifest.facets?.host?.entry],
    ['manifest.client.entry', manifest.facets?.client?.entry],
  ]
  for (const [label, rel] of entries) {
    ok(typeof rel === 'string' && existsSync(join(ROOT, rel)), `入口缺失 ${label}: ${rel}`)
  }
  for (const [k, v] of Object.entries(pkg.exports ?? {})) {
    const target = typeof v === 'string' ? v : v?.default
    ok(typeof target === 'string' && existsSync(join(ROOT, target)), `exports[${k}] 指向不存在的文件 ${target}`)
  }
  for (const f of pkg.files ?? []) {
    ok(existsSync(join(ROOT, f)), `package.files 项不存在: ${f}`)
  }
  for (const req of ['cordis.patch.yml', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'dsh-plugin.json']) {
    ok((pkg.files ?? []).includes(req), `package.files 缺少 ${req}`)
  }
  // GitHub / git 源码安装与预构建 Release tarball 契约
  ok((pkg.files ?? []).includes('dist') && (pkg.files ?? []).includes('skills/dist'), 'package.files 缺少 dist 或 skills/dist')
  ok(typeof pkg.scripts?.prepare === 'string' && pkg.scripts.prepare.includes('prepare-git-install.mjs'), '缺少 GitHub 安装 prepare 脚本')
  for (const [label, rel] of [
    ['prepare', 'scripts/prepare-git-install.mjs'],
    ['pack:release', 'scripts/pack-release.mjs'],
    ['host:github', 'scripts/host-github-smoke.mjs'],
  ]) {
    ok(existsSync(join(ROOT, rel)), `缺少 ${label} 脚本: ${rel}`)
  }
  ok(typeof pkg.repository?.url === 'string' && pkg.repository.url.includes('github.com/'), 'package.repository 缺失或非 GitHub')
  ok(Array.isArray(manifest.permissions) && manifest.permissions.length >= 3, 'manifest.permissions 缺失')
  for (const p of manifest.permissions ?? []) {
    ok(
      typeof p.name === 'string' && typeof p.scope === 'string' && typeof p.reason === 'string' && p.reason.length > 8,
      `permission 字段不完整: ${JSON.stringify(p)}`,
    )
  }
  const tools = manifest.contributes?.['x-tool-namespaces']?.[0]?.tools ?? []
  ok(tools.length === 7, `x-tool-namespaces tools 应为 7 个，实际 ${tools.length}`)
  const routes = manifest.contributes?.['x-routes']?.[0]?.routes ?? []
  ok(routes.length >= 12, `x-routes 数量异常: ${routes.length}`)
  const prefixes = new Set(routes.map((r) => String(r.path).startsWith('/api/pstack-plus/') && ['GET', 'POST', 'PUT'].includes(r.method)))
  ok(prefixes.size === 1 && prefixes.has(true), 'x-routes 存在非法前缀/方法')
  const components = manifest.contributes?.['x-components']?.[0]
  ok(components?.id === 'dsh-pstack-plus' && components?.entry === 'dsh-pstack-plus', 'x-components id/entry 不一致')
  ok(
    Array.isArray(components?.slots) && components.slots.includes('main') && components.slots.includes('sidebar.panellist'),
    'x-components.slots 缺失',
  )
}

// 构建产物契约
const hostEntry = join(ROOT, 'dist', 'host', 'index.js')
if (existsSync(hostEntry)) {
  const code = readFileSync(hostEntry, 'utf8')
  const assemblyPath = join(ROOT, 'dist', 'host', 'assembly.js')
  const assemblyCode = existsSync(assemblyPath) ? readFileSync(assemblyPath, 'utf8') : ''
  ok(/export\s+function\s+apply\s*\(/.test(code), 'dist/host/index.js 缺少 export function apply')
  ok(/PSTACK_PLUS_HOME|DSH_HOME/.test(code + assemblyCode), 'dist/host 缺少数据目录环境解析')
} else errors.push('缺少 dist/host/index.js（先运行 npm run build）')

const clientEntry = join(ROOT, 'dist', 'client.js')
if (existsSync(clientEntry)) {
  const code = readFileSync(clientEntry, 'utf8')
  ok(code.includes('window.__ModuleLoader__.load'), 'dist/client.js 未使用宿主 ModuleLoader 协议')
  ok(code.includes("id: 'dsh-pstack-plus'"), 'dist/client.js ModuleLoader id 不一致')
  ok(code.includes('stylesheets'), 'dist/client.js 缺少 stylesheets 元数据')
  ok(code.includes('createClient'), 'dist/client.js 缺少 createClient')
  ok(!/node:(fs|child_process|http|net|tls|dns)/.test(code), 'dist/client.js 疑似打包了 Node IO 模块')
  ok(statSync(clientEntry).size < 512 * 1024, `dist/client.js 体积过大: ${statSync(clientEntry).size}`)
} else errors.push('缺少 dist/client.js（先运行 npm run build:client）')

if (skillsManifest) {
  ok(skillsManifest.skills?.length === 60, `技能应为 60 个，实际 ${skillsManifest.skills?.length}`)
  ok(skillsManifest.agents?.length === 2, `agents 应为 2 个，实际 ${skillsManifest.agents?.length}`)
  ok(
    skillsManifest.totals?.playbookCount === 22 ||
      skillsManifest.playbookCount === 22 ||
      skillsManifest.skills?.reduce((n, s) => n + (s.playbookCount ?? 0), 0) === 22,
    'playbook 总数应为 22',
  )
  const modelInvocable = (skillsManifest.skills ?? []).filter((s) => s.invocation?.modelInvocable).map((s) => s.name)
  ok(modelInvocable.length >= 1 && modelInvocable.includes('setup-pstack'), `modelInvocable 异常: ${modelInvocable.join(',')}`)
} else errors.push('缺少 skills/dist/manifest.json')

// cordis patch 配置键白名单与 settings.ts 对齐
const patchFile = join(ROOT, 'cordis.patch.yml')
if (existsSync(patchFile)) {
  const patch = readFileSync(patchFile, 'utf8')
  ok(patch.includes('id: dsh-pstack-plus') && patch.includes('name: dsh-pstack-plus'), 'cordis.patch.yml id/name 不一致')
  ok(!patch.includes('restrictNativeSubagent'), 'cordis.patch.yml 含未识别遗留键 restrictNativeSubagent')
}

if (warnings.length) for (const w of warnings) console.warn(`[check-install] WARN ${w}`)
if (errors.length) {
  for (const e of errors) console.error(`[check-install] ERROR ${e}`)
  console.error(`[check-install] FAILED errors=${errors.length}`)
  process.exit(1)
}
console.log(`[check-install] OK manifest=${manifest?.version} entries+skills+client verified warnings=${warnings.length}`)
