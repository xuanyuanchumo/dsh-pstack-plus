/**
 * 技能构建引擎：读取上游 pin、应用确定性规则、生成 dist 与哈希。
 * 纯 Node 标准库，无第三方依赖；所有输出不含时间戳（保证两次构建哈希一致）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export const FORBIDDEN_TOKENS = [
  'subagent_type',
  'AskQuestion',
  'AskUserQuestion',
  'run_in_background',
  '.cursor/',
  'pstack-models.mdc',
  'claude-opus-5-5',
  'gemini-4-neon',
  'cursor-team-kit',
  'environment: "cloud"',
  '/Users/',
]

export const TRANSFORM_VERSION = 1
export const UPSTREAM_META = {
  repo: 'https://github.com/backnotprop/pstack',
  version: '0.15.51',
  commit: '8b6f0a1f7f2bb11009816b76701f03ed5ebb56c7',
  license: 'MIT',
  author: 'Lauren Tan',
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** 递归列出目录下所有文件（posix 相对路径，排序）。 */
export function listFiles(root) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) out.push(relative(root, abs).split(sep).join('/'))
    }
  }
  walk(root)
  return out.sort()
}

/** 解析简单 YAML frontmatter（key: value 行）。 */
export function parseFrontmatter(text) {
  const src = text.replace(/\r\n/g, '\n')
  if (!src.startsWith('---\n')) return { meta: {}, body: src }
  const end = src.indexOf('\n---\n', 4)
  if (end < 0) return { meta: {}, body: src }
  const meta = {}
  for (const line of src.slice(4, end).split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    if (value === 'true') value = true
    else if (value === 'false') value = false
    else if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1)
    meta[m[1]] = value
  }
  return { meta, body: src.slice(end + 5) }
}

function escapeYaml(value) {
  const s = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return /[:#"'`]/.test(s) ? JSON.stringify(s) : s
}

function applyRules(body, rules, report) {
  let text = body
  for (const rule of rules) {
    let hits = 0
    for (const rep of rule.replacements ?? []) {
      const re = new RegExp(rep.pattern, rep.flags ?? 'g')
      text = text.replace(re, (...args) => {
        hits += 1
        return typeof rep.replace === 'string' ? rep.replace.replace(/\$(\d+)/g, (_, n) => args[Number(n) - 1] ?? '') : rep.replace
      })
    }
    if (hits > 0) report.push({ ruleId: rule.id, matches: hits })
  }
  return text
}

export function classifySkill(name) {
  if (name.startsWith('principle-')) return 'principles'
  if (['poteto-mode', 'poteto-help', 'automate-me', 'ketchup', 'ketchup-video', 'bro'].includes(name)) return 'mode'
  if (['setup-pstack', 'make-bot-ui'].includes(name)) return 'config'
  if (['arena', 'swarm', 'interrogate', 'show-me-your-work', 'architect', 'benchmark-checklist', 'blast-radius'].includes(name))
    return 'review-delegate'
  if (
    ['unslop', 'technical-writing', 'no-prose', 'no-comments', 'teach', 'in-your-own-words', 'why', 'how', 'reframe', 'sharpen'].includes(
      name,
    )
  )
    return 'writing'
  const diagnostics = [
    'correct',
    'figure-it-out',
    'tdd',
    'typescript-best-practices',
    'statechart',
    'create-verification-skill',
    'maintain-verification-skill',
    'create-formal-verification-skill',
    'maintain-formal-verification-skill',
  ]
  if (diagnostics.includes(name)) return 'diagnostics'
  return 'engineering'
}

/** 扫描禁止令牌；用 <!-- psp:allow-legacy --> 包裹的段落放行。 */
export function scanForbidden(text) {
  const withoutAllowed = text.replace(/<!--\s*psp:allow-legacy\s*-->[\s\S]*?<!--\s*\/psp:allow-legacy\s*-->/g, '')
  const hits = []
  for (const token of FORBIDDEN_TOKENS) {
    let idx = withoutAllowed.indexOf(token)
    while (idx >= 0) {
      hits.push({ token, index: idx })
      idx = withoutAllowed.indexOf(token, idx + token.length)
    }
  }
  return hits
}

function isBannerSkill(name, rules) {
  return rules.banner?.skill === name
}

function compileMarkdown(text, { rules, isSkill, skillName }) {
  const report = []
  const { meta, body } = parseFrontmatter(text)
  let outBody = applyRules(body, rules.rules, report)
  if (isSkill && isBannerSkill(skillName, rules)) {
    const banner = rules.banner.text.replace(/\\n/g, '\n')
    outBody = `\n${banner}\n${outBody.replace(/^\n+/, '\n')}`
    report.push({ ruleId: 'R-16', matches: 1 })
  }
  const desc = String(meta.description ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1024)
  const head = ['---', `name: ${meta.name ?? skillName ?? ''}`, `description: ${escapeYaml(desc)}`]
  for (const [k, v] of Object.entries(meta)) {
    if (['name', 'description'].includes(k) || typeof v === 'object') continue
    head.push(`${k}: ${typeof v === 'boolean' ? v : escapeYaml(v)}`)
  }
  head.push('---', '')
  return { meta: { ...meta, description: desc }, text: `${head.join('\n')}\n${outBody}`, report }
}

/**
 * 编译全部技能。
 * @param {string} root 仓库根
 * @returns {{manifest:object, report:object, files:Map<string,string>, lock:object}}
 */
export function compileAll(root) {
  const upstreamRoot = join(root, 'skills', 'upstream')
  const rules = JSON.parse(readFileSync(join(root, 'skills', 'transform-rules.json'), 'utf8'))
  const skillsRoot = join(upstreamRoot, 'skills')
  const names = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  const distFiles = new Map()
  const skills = []
  const report = { transformVersion: rules.transformVersion ?? TRANSFORM_VERSION, files: [], forbidden: [] }
  let playbookTotal = 0

  for (const name of names) {
    const dir = join(skillsRoot, name)
    const relFiles = listFiles(dir)
    const skillMdRel = relFiles.find((f) => f === 'SKILL.md')
    if (!skillMdRel) throw new Error(`skill ${name} 缺少 SKILL.md`)
    const raw = readFileSync(join(dir, skillMdRel), 'utf8')
    const compiled = compileMarkdown(raw, { rules, isSkill: true, skillName: name })
    const invocation =
      compiled.meta['disable-model-invocation'] === true
        ? { modelInvocable: false, userInvocable: true }
        : { modelInvocable: true, userInvocable: true }
    const hasScripts = relFiles.some((f) => f.startsWith('scripts/'))
    const playbooks = relFiles.filter((f) => f.startsWith('playbooks/') && f.endsWith('.md'))
    playbookTotal += playbooks.length
    let dirBytes = 0
    const outFiles = []
    for (const rel of relFiles) {
      const isTransformable = rel.endsWith('.md') && !rel.startsWith('references/') && !rel.startsWith('scripts/')
      const buf = readFileSync(join(dir, rel))
      let outBuf
      if (isTransformable && rel !== 'SKILL.md') {
        const c = compileMarkdown(buf.toString('utf8'), { rules, isSkill: false, skillName: name })
        outBuf = Buffer.from(c.text, 'utf8')
        if (c.report.length)
          report.files.push({ file: `skills/${name}/${rel}`, rules: c.report, beforeHash: sha256(buf), afterHash: sha256(outBuf) })
      } else if (rel === 'SKILL.md') {
        outBuf = Buffer.from(compiled.text, 'utf8')
      } else {
        outBuf = buf
      }
      const outRel = `skills/${name}/${rel}`
      distFiles.set(outRel, outBuf)
      outFiles.push({ path: rel, sha256: sha256(outBuf), size: outBuf.length })
      dirBytes += outBuf.length
      if (rel === 'SKILL.md') {
        const scanHits = scanForbidden(outBuf.toString('utf8'))
        if (scanHits.length) report.forbidden.push({ file: outRel, hits: scanHits.slice(0, 8) })
      }
    }
    if (compiled.report.length) {
      report.files.push({
        file: `skills/${name}/SKILL.md`,
        rules: compiled.report,
        beforeHash: sha256(raw),
        afterHash: sha256(Buffer.from(compiled.text, 'utf8')),
      })
    }
    if (dirBytes > 1024 * 1024) throw new Error(`skill ${name} 超过 1 MiB 大小护栏`)
    skills.push({
      name,
      description: String(compiled.meta.description ?? '').slice(0, 1024),
      invocation,
      source: 'upstream',
      category: classifySkill(name),
      playbookCount: playbooks.length,
      hasScripts,
      files: outFiles.map((f) => f.path),
    })
  }

  // agents（persona）也应用同一套文本规则，输出到 dist/agents。
  const agentsRoot = join(upstreamRoot, 'agents')
  const agents = []
  for (const fileName of listFiles(agentsRoot).filter((f) => f.endsWith('.md'))) {
    const raw = readFileSync(join(agentsRoot, fileName), 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const fileReport = []
    const outBody = applyRules(body, rules.rules, fileReport)
    const outBuf = Buffer.from(outBody, 'utf8')
    distFiles.set(`agents/${fileName}`, outBuf)
    if (fileReport.length)
      report.files.push({ file: `agents/${fileName}`, rules: fileReport, beforeHash: sha256(raw), afterHash: sha256(outBuf) })
    agents.push({
      name: String(meta.name ?? fileName.replace(/\.md$/, '')),
      file: fileName,
      description: String(meta.description ?? ''),
      sha256: sha256(outBuf),
    })
  }

  // Vendored runtime dependency for watch-pr (commander, MIT): copied from devDependencies 以保证离线可运行与可复现。
  const commanderRoot = join(root, 'node_modules', 'commander')
  if (!existsSync(join(commanderRoot, 'package.json'))) throw new Error('缺少 node_modules/commander（请先 npm install）')
  const commanderPkg = JSON.parse(readFileSync(join(commanderRoot, 'package.json'), 'utf8'))
  if (commanderPkg.version !== '14.0.0') throw new Error(`commander 版本应为 14.0.0，实际 ${commanderPkg.version}`)
  for (const rel of ['package.json', 'LICENSE', ...listFiles(join(commanderRoot, 'lib')).map((f) => `lib/${f}`)]) {
    const buf = readFileSync(join(commanderRoot, rel))
    distFiles.set(`skills/poteto-mode/scripts/node_modules/commander/${rel}`, buf)
  }

  const upstreamFiles = listFiles(upstreamRoot).filter((f) => f !== 'upstream.lock.json')
  const lockFiles = upstreamFiles.map((f) => {
    const buf = readFileSync(join(upstreamRoot, f))
    return { path: f, sha256: sha256(buf), size: buf.length }
  })
  const contentEntries = [...distFiles.entries()].sort(([a], [b]) => a.localeCompare(b))
  const compiledHash = sha256(contentEntries.map(([p, b]) => `${p}:${sha256(b)}`).join('\n'))
  const manifest = {
    schemaVersion: 1,
    plugin: 'dsh-pstack-plus',
    upstream: { version: UPSTREAM_META.version, commit: UPSTREAM_META.commit },
    transformVersion: rules.transformVersion ?? TRANSFORM_VERSION,
    compiledHash,
    counts: {
      skills: skills.length,
      modelInvocable: skills.filter((s) => s.invocation.modelInvocable).length,
      playbooks: playbookTotal,
      agents: agents.length,
    },
    skills,
    agents,
  }
  report.compiledHash = compiledHash
  report.ruleIds = rules.rules.map((r) => r.id)
  const lock = {
    schemaVersion: 1,
    upstream: {
      repo: UPSTREAM_META.repo,
      version: UPSTREAM_META.version,
      commit: UPSTREAM_META.commit,
      license: UPSTREAM_META.license,
      author: UPSTREAM_META.author,
      syncedAt: '2026-12-28',
    },
    transformVersion: rules.transformVersion ?? TRANSFORM_VERSION,
    files: lockFiles,
    compiled: { hash: compiledHash, count: skills.length, playbooks: playbookTotal, agents: agents.length },
  }
  return { manifest, report, files: distFiles, lock }
}
