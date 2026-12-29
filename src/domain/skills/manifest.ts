/** 技能清单数据模型与纯校验（构建脚本产出、运行时读取）。 */
import { MAX_SKILL_DESCRIPTION, MAX_SKILL_BODY_BYTES, SKILL_NAME_RE } from '../../shared/constants.js'
import { utf8ByteLength } from '../../shared/util.js'

export interface SkillManifestEntry {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  category?: string
  playbookCount?: number
  hasScripts?: boolean
  files?: string[]
}

export interface SkillManifestAgent {
  name: string
  file: string
  description?: string
  sha256?: string
}

export interface SkillManifest {
  schemaVersion: number
  plugin: string
  compiledHash: string
  transformVersion?: number
  counts?: { skills: number; modelInvocable?: number; playbooks?: number; agents?: number }
  skills: SkillManifestEntry[]
  agents?: SkillManifestAgent[]
}

export function validateManifest(raw: unknown): { ok: true; manifest: SkillManifest } | { ok: false; problems: string[] } {
  const problems: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['manifest 不是对象'] }
  const m = raw as Partial<SkillManifest>
  if (m.schemaVersion !== 1) problems.push(`schemaVersion 应为 1（实际 ${String(m.schemaVersion)}）`)
  if (typeof m.compiledHash !== 'string' || !/^[0-9a-f]{16,64}$/.test(m.compiledHash)) problems.push('compiledHash 缺失或格式错误')
  if (!Array.isArray(m.skills)) problems.push('skills 必须是数组')
  else {
    const seen = new Set<string>()
    for (const s of m.skills) {
      if (!s || typeof s !== 'object') {
        problems.push('skills 含非对象条目')
        continue
      }
      if (typeof s.name !== 'string' || !SKILL_NAME_RE.test(s.name)) problems.push(`非法技能名 ${String(s.name)}`)
      else if (seen.has(s.name)) problems.push(`技能名重复 ${s.name}`)
      else seen.add(s.name)
      if (typeof s.description !== 'string' || s.description.length === 0 || s.description.length > MAX_SKILL_DESCRIPTION)
        problems.push(`${String(s.name)}: description 缺失或过长`)
      if (!s.invocation || typeof s.invocation.modelInvocable !== 'boolean' || typeof s.invocation.userInvocable !== 'boolean')
        problems.push(`${String(s.name)}: invocation 非法`)
      if (Array.isArray(s.files)) {
        for (const f of s.files)
          if (typeof f !== 'string' || f.includes('..') || f.startsWith('/') || f.includes('\\'))
            problems.push(`${String(s.name)}: 非法文件条目 ${String(f)}`)
      }
    }
  }
  if (Array.isArray(m.agents)) {
    for (const a of m.agents) {
      if (
        !a ||
        typeof a.name !== 'string' ||
        !SKILL_NAME_RE.test(a.name) ||
        typeof a.file !== 'string' ||
        a.file.includes('..') ||
        a.file.includes('/')
      ) {
        problems.push(`agent 条目非法：${JSON.stringify(a)}`)
      }
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, manifest: m as SkillManifest }
}

/** 去掉 YAML frontmatter，仅保留 Markdown 正文（宿主 SkillDefinition.content 约定）。 */
export function stripFrontmatter(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text)
  if (!m) return text
  return text.slice(m[0].length).replace(/^\s+/, '')
}

export function bodySizeOk(text: string): boolean {
  return utf8ByteLength(text) <= MAX_SKILL_BODY_BYTES
}
