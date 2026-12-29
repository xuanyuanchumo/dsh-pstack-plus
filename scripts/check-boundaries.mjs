#!/usr/bin/env node
/**
 * ADR-007 静态门禁：单文件行数（300 预警 / 400 硬上限）、分层依赖、循环依赖、危险 API、TODO 标注。
 * 零第三方依赖；内置正/负例自测（virtual 文件集）防止门禁形同虚设。
 * 用法：node scripts/check-boundaries.mjs [--selftest-only]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HARD = 400
const WARN = 300
const LINE_SOFT = 200

// 精确豁免列表（ADR-007 决策 2；仅生成物/上游只读资产，不接受宽泛 glob）
const EXACT_EXEMPT = new Set(['skills/dist/manifest.json', 'skills/upstream.lock.json', 'skills/transform-rules.json', 'package-lock.json'])
const EXEMPT_PREFIXES = ['dist/', 'skills/dist/', 'skills/upstream/', 'node_modules/', 'docs/']

const isExempt = (rel) => EXACT_EXEMPT.has(rel) || EXEMPT_PREFIXES.some((p) => rel.startsWith(p))
const norm = (p) => p.split(sep).join('/')

function scanSourceFiles() {
  const roots = ['src', 'scripts', 'tests']
  const files = []
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const abs = join(dir, name)
      const st = statSync(abs)
      if (st.isDirectory()) walk(abs)
      else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name)) {
        const rel = norm(relative(ROOT, abs))
        if (!isExempt(rel)) files.push({ rel, abs, text: readFileSync(abs, 'utf8') })
      }
    }
  }
  for (const r of roots) walk(join(ROOT, r))
  for (const f of ['package.json', 'tsconfig.json', 'vite.config.ts', 'cordis.patch.yml', 'dsh-plugin.json']) {
    const abs = join(ROOT, f)
    if (existsSync(abs)) files.push({ rel: f, abs, text: readFileSync(abs, 'utf8') })
  }
  return files
}

function stripCommentLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim()
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return ''
      return line.replace(/\/\/.*$/, '')
    })
    .join('\n')
}

function extractImports(text) {
  const code = stripCommentLines(text)
  const specs = []
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
  let m
  while ((m = re.exec(code))) specs.push({ spec: m[1], typeOnly: /^(?:import|export)\s+type\s/.test(m[0]) })
  const dyn = /import\(\s*['"]([^'"]+)['"]\s*\)/g
  while ((m = dyn.exec(code))) specs.push({ spec: m[1], typeOnly: false })
  return specs
}

function resolveRelative(fromRel, spec) {
  const base = resolve(ROOT, dirname(fromRel), spec)
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    join(base, 'index.ts'),
  ]
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      return norm(relative(ROOT, c))
    }
  }
  // 未落盘的文件（虚拟测试）：按 spec 规范化
  return norm(relative(ROOT, base)).replace(/\.js$/, '.ts')
}

function layerViolation(rel, spec) {
  const from = rel.startsWith('src/') ? rel.split('/')[1] : null // domain/shared/app/host/client
  if (!from) return null
  if (spec.startsWith('@deepseek-ai/')) {
    return from === 'host' ? null : `分层违规：${rel} 不允许导入宿主包 ${spec}`
  }
  const nodeBuiltin =
    spec.startsWith('node:') || ['fs', 'path', 'crypto', 'child_process', 'http', 'os', 'url', 'util', 'stream'].includes(spec)
  if (nodeBuiltin) {
    if (from === 'host') return null
    if (from === 'app') {
      const pure = ['node:path', 'node:crypto']
      if (pure.includes(spec)) return null
      return `分层违规：app 仅允许纯 Node 内建 node:path/node:crypto，禁止 ${spec}（${rel}）`
    }
    if (from === 'shared') {
      if (rel === 'src/shared/util.ts' && spec === 'node:crypto') return null
      return `分层违规：shared 禁止 Node 内建 ${spec}（${rel}）`
    }
    return `分层违规：${from} 禁止导入 Node 内建 ${spec}（${rel}）`
  }
  if (!spec.startsWith('.')) return null
  const target = resolveRelative(rel, spec)
  const to = target.startsWith('src/') ? target.split('/')[1] : null
  if (!to) return null
  if (from === 'domain' && (to === 'app' || to === 'host' || to === 'client' || (to === 'shared' && false))) {
    return `分层违规：domain 不允许依赖 ${to}（${rel} → ${spec}）`
  }
  if (from === 'shared' && ['domain', 'app', 'host', 'client'].includes(to)) return `分层违规：shared 不允许依赖 ${to}（${rel} → ${spec}）`
  if (from === 'app' && ['host', 'client'].includes(to)) return `分层违规：app 不允许依赖 ${to}（${rel} → ${spec}）`
  if (from === 'host' && to === 'client') return `分层违规：host 不允许依赖 client（${rel} → ${spec}）`
  if (from === 'client' && (to === 'host' || to === 'app')) return `分层违规：client 不允许依赖 ${to}（${rel} → ${spec}）`
  if (from === 'client' && ['react', 'react/jsx-runtime'].includes(spec)) return null
  return null
}

function scanDangerous(rel, text, warnings, errors) {
  if (rel === 'scripts/check-boundaries.mjs') return // 门禁脚本自身包含待检测模式字面量
  const code = stripCommentLines(text)
  const from = rel.startsWith('src/') ? rel.split('/')[1] : null
  const lines = code.split('\n')
  const isDecl = (line) => /set(?:Timeout|Interval)\s*\([^)]*\b(?:fn\s*:\s*\(|ms\s*:\s*number)/.test(line)
  lines.forEach((line, idx) => {
    const ln = idx + 1
    if (/dangerouslySetInnerHTML|\.innerHTML\s*=|javascript:/.test(line)) errors.push(`危险 API：${rel}:${ln} ${line.trim().slice(0, 80)}`)
    if (/\beval\s*\(|new\s+Function\s*\(/.test(line)) errors.push(`危险 API：${rel}:${ln} ${line.trim().slice(0, 80)}`)
    if (from === 'domain' || from === 'shared') {
      if (/(^|[^.\w])set(?:Timeout|Interval)\s*\(/.test(line) && !isDecl(line))
        errors.push(`时钟违规：${rel}:${ln} 禁止直接使用 setTimeout/setInterval（使用 ClockPort）`)
      if (/(?<![A-Za-z0-9_$])Buffer\b/.test(line))
        errors.push(`纯净违规：${rel}:${ln} 禁止 Buffer（使用 shared/util 的 UTF-8/base64url 工具）`)
    }
    if (from === 'app' && /(^|[^.\w])set(?:Timeout|Interval)\s*\(/.test(line) && !isDecl(line)) {
      errors.push(`时钟违规：${rel}:${ln} app 层必须使用 ClockPort.setTimeout/setInterval`)
    }
    if (from === 'client' && /\bfetch\s*\(/.test(line) && !/API_BASE|fetch\s*\(\s*`\$\{API_BASE\}/.test(line)) {
      errors.push(`网络违规：${rel}:${ln} client 仅允许经 src/client/api.ts 访问相对 API_BASE`)
    }
    if (from === 'host' && /from\s+['"](?:node:)?(?:https?|net|tls|dns)['"]/.test(line) && !/^\s*import\s+type\b/.test(line.trim())) {
      errors.push(`网络违规：${rel}:${ln} host 层禁止出站网络导入（仅允许 HTTP 服务端类型）`)
    }
  })
}

function findCycles(edges) {
  const color = new Map()
  const cycles = []
  const stack = []
  const dfs = (u) => {
    color.set(u, 1)
    stack.push(u)
    for (const v of edges.get(u) ?? []) {
      const c = color.get(v) ?? 0
      if (c === 1) {
        const idx = stack.indexOf(v)
        cycles.push([...stack.slice(idx), v].join(' → '))
      } else if (c === 0) dfs(v)
    }
    stack.pop()
    color.set(u, 2)
  }
  for (const u of edges.keys()) if ((color.get(u) ?? 0) === 0) dfs(u)
  return cycles
}

/** 纯分析函数（虚拟文件集自测）：files 为 { rel: text }，edges 由调用方给出/计算。 */
export function analyze(files, opts = {}) {
  const errors = []
  const warnings = []
  const longLines = []
  const edges = new Map()
  const todos = []
  for (const [rel, text] of Object.entries(files)) {
    if (opts.skipPaths?.some((p) => rel.startsWith(p))) continue
    const lineCount = text.split(/\r?\n/).length
    if (lineCount > HARD) errors.push(`行数超限：${rel} ${lineCount} > ${HARD}（请按职责拆分）`)
    else if (lineCount > WARN) warnings.push(`行数预警：${rel} ${lineCount} > ${WARN}`)
    text.split(/\r?\n/).forEach((l, i) => {
      if (l.length > LINE_SOFT) longLines.push(`${rel}:${i + 1} 行长 ${l.length}`)
    })
    if (rel !== 'scripts/check-boundaries.mjs')
      for (const m of text.matchAll(/TODO\b([^\n]*)/g)) {
        if (!/\(M\d+\)|@[A-Za-z0-9_-]+/.test(m[0])) todos.push(`${rel}: ${m[0].trim().slice(0, 80)}`)
      }
    const imports = extractImports(text)
    for (const imp of imports) {
      const v = layerViolation(rel, imp.spec)
      if (v) errors.push(v)
    }
    scanDangerous(rel, text, warnings, errors)
    if (rel.startsWith('src/') && !opts.skipCycleFor?.includes(rel)) {
      const list = []
      for (const imp of imports) {
        if (!imp.spec.startsWith('.')) continue
        const target = opts.resolveTarget ? opts.resolveTarget(rel, imp.spec) : resolveRelative(rel, imp.spec)
        if (target && !target.includes('node_modules')) list.push(target)
      }
      edges.set(rel, list)
    }
  }
  for (const c of findCycles(edges)) errors.push(`循环依赖：${c}`)
  if (longLines.length) warnings.push(...longLines.slice(0, 20).map((x) => `单行过长：${x}`))
  if (todos.length) warnings.push(...todos.slice(0, 20).map((x) => `TODO 无归属：${x}`))
  return { errors, warnings }
}

export function selfTest() {
  const line = (n) => Array.from({ length: n }, (_, i) => `const x${i} = ${i}`).join('\n')
  const cases = []
  // 1) >400 行失败
  const r1 = analyze({ 'src/app/big.ts': line(401) }, { resolveTarget: () => null })
  cases.push(['超 400 行必须失败', r1.errors.some((e) => e.includes('行数超限'))])
  // 2) 精确豁免生效
  const r2 = analyze({ 'skills/dist/x.ts': line(500), 'dist/host/index.js': line(500) }, { skipPaths: ['skills/dist/', 'dist/'] })
  cases.push(['精确豁免生效', r2.errors.length === 0])
  // 3) 跨层导入失败（domain → node:fs / app → host）
  const r3 = analyze({
    'src/domain/a.ts': `import { readFileSync } from 'node:fs'\nimport { x } from '../host/b.js'\nconst y = 1`,
    'src/host/b.ts': 'export const x = 1',
  })
  cases.push(['domain 导入 node:fs 必须失败', r3.errors.some((e) => e.includes('node:fs'))])
  cases.push(['domain 导入 host 必须失败', r3.errors.some((e) => e.includes('domain 不允许依赖 host'))])
  // 4) 循环依赖失败
  const r4 = analyze({
    'src/app/a.ts': `import { b } from './b.js'\nexport const a = () => b`,
    'src/app/b.ts': `import { a } from './a.js'\nexport const b = () => a`,
  })
  cases.push(['循环依赖必须失败', r4.errors.some((e) => e.includes('循环依赖'))])
  // 5) 直接 setTimeout app 层失败
  const r5 = analyze({ 'src/app/c.ts': `export function f() { setTimeout(() => {}, 1) }` })
  cases.push(['app 层 setTimeout 必须失败', r5.errors.some((e) => e.includes('时钟违规'))])
  const failed = cases.filter(([, ok]) => !ok).map(([n]) => n)
  if (failed.length) {
    console.error(`[check-boundaries] SELFTEST FAILED: ${failed.join('; ')}`)
    process.exit(1)
  }
  return cases.length
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cases = selfTest()
  if (!process.argv.includes('--selftest-only')) {
    const files = Object.fromEntries(scanSourceFiles().map((f) => [f.rel, f.text]))
    const { errors, warnings } = analyze(files)
    for (const w of warnings) console.warn(`[check-boundaries] WARN ${w}`)
    if (errors.length) {
      for (const e of errors) console.error(`[check-boundaries] ERROR ${e}`)
      console.error(`[check-boundaries] FAILED errors=${errors.length} warnings=${warnings.length} (selftest ${cases} cases)`)
      process.exit(1)
    }
    console.log(`[check-boundaries] OK files=${Object.keys(files).length} errors=0 warnings=${warnings.length} (selftest ${cases} cases)`)
  } else {
    console.log(`[check-boundaries] selftest OK (${cases} cases)`)
  }
}
