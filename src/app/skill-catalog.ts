/**
 * SkillCatalog：读取 skills/dist/manifest.json，向宿主 skills provider 提供候选与按需正文，
 * 同时作为 PromptPort（预置 persona 读取）与 UI/API 的技能目录来源。
 * 只读、按需加载、LRU 上限 32 个技能正文（≤512KiB/个，总内存受控）。
 */
import { join } from 'node:path'
import { MAX_SKILL_BODY_BYTES, PLUGIN_ID, SKILL_NAME_RE } from '../shared/constants.js'
import { fail, ok, type Result } from '../shared/errors.js'
import { truncateBytes } from '../shared/util.js'
import { bodySizeOk, stripFrontmatter, validateManifest, type SkillManifest, type SkillManifestEntry } from '../domain/skills/manifest.js'
import type { FilePort, LoggerPort, Settings } from './ports.js'

export interface SkillCandidateData {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: 'bundled'
  provider: string
  rank: number
  locator: string
  path: string
  resourceBase: { kind: 'directory'; path: string }
  metadata: Record<string, unknown>
}

export interface SkillDefinitionData extends Omit<SkillCandidateData, 'rank' | 'locator'> {
  content: string
}

export interface SkillUiSummary {
  name: string
  description: string
  category: string
  modelInvocable: boolean
  userInvocable: boolean
  playbookCount: number
  hasScripts: boolean
  available: boolean
}

export class SkillCatalog {
  private manifest: SkillManifest | null = null
  private readonly byName = new Map<string, SkillManifestEntry>()
  private readonly bodyCache = new Map<string, string>()
  private readonly unavailable = new Set<string>()
  private loadError: string | null = null
  private readonly providerName = PLUGIN_ID

  constructor(
    private readonly deps: {
      files: FilePort
      logger: LoggerPort
      distDir: string
      settings: () => Settings
    },
  ) {}

  async init(): Promise<Result<{ skills: number; compiledHash: string }>> {
    const { files, distDir, logger } = this.deps
    this.loadError = null
    try {
      const raw = await files.readText(join(distDir, 'manifest.json'))
      if (raw === null) {
        this.loadError = 'skills/dist/manifest.json 缺失'
        logger.error('skills.manifest_missing', { distDir })
        return fail('PSTACK_SKILL_INVALID', undefined, this.loadError)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (e) {
        this.loadError = `manifest JSON 解析失败：${(e as Error).message}`
        logger.error('skills.manifest_corrupt', { error: this.loadError })
        return fail('PSTACK_SKILL_INVALID', undefined, this.loadError)
      }
      const checked = validateManifest(parsed)
      if (!checked.ok) {
        this.loadError = checked.problems.join('；')
        logger.error('skills.manifest_invalid', { problems: checked.problems.slice(0, 5) })
        return fail('PSTACK_SKILL_INVALID', undefined, this.loadError)
      }
      this.manifest = checked.manifest
      this.byName.clear()
      this.bodyCache.clear()
      this.unavailable.clear()
      for (const s of checked.manifest.skills) this.byName.set(s.name, s)
      // 抽样/存在性校验：仅 stat 所有 SKILL.md（60 次轻量 stat，可发现安装不完整）
      const missing: string[] = []
      for (const s of checked.manifest.skills) {
        if (!/^[a-z0-9-]+$/.test(s.name)) continue
        const st = await files.stat(join(distDir, 'skills', s.name, 'SKILL.md')).catch(() => null)
        if (!st || !st.isFile) {
          missing.push(s.name)
          this.unavailable.add(s.name)
        }
      }
      if (missing.length) logger.warn('skills.files_missing', { missing: missing.slice(0, 10), count: missing.length })
      logger.info('skills.loaded', {
        skills: checked.manifest.skills.length,
        unavailable: missing.length,
        compiledHash: checked.manifest.compiledHash.slice(0, 12),
      })
      return ok({ skills: checked.manifest.skills.length, compiledHash: checked.manifest.compiledHash })
    } catch (e) {
      this.loadError = e instanceof Error ? e.message : String(e)
      logger.error('skills.init_failed', { error: this.loadError })
      return fail('PSTACK_SKILL_INVALID', undefined, this.loadError)
    }
  }

  get error(): string | null {
    return this.loadError
  }
  get compiledHash(): string {
    return this.manifest?.compiledHash ?? ''
  }
  get skillCount(): number {
    return this.byName.size
  }

  private skillDir(name: string): string {
    return join(this.deps.distDir, 'skills', name)
  }

  candidates(): SkillCandidateData[] {
    const { settings } = this.deps
    if (!settings().skillsEnabled || !this.manifest) return []
    const rank = settings().skillsRank
    const out: SkillCandidateData[] = []
    for (const s of this.manifest.skills) {
      if (!SKILL_NAME_RE.test(s.name) || this.unavailable.has(s.name)) continue
      const dir = this.skillDir(s.name)
      out.push({
        name: s.name,
        description: s.description.slice(0, 1024),
        invocation: { ...s.invocation },
        source: 'bundled',
        provider: this.providerName,
        rank,
        locator: s.name,
        path: join(dir, 'SKILL.md'),
        resourceBase: { kind: 'directory', path: dir },
        metadata: { category: s.category ?? 'general', playbookCount: s.playbookCount ?? 0, hasScripts: !!s.hasScripts },
      })
    }
    return out
  }

  private async readBody(name: string): Promise<string | null> {
    if (!SKILL_NAME_RE.test(name)) return null
    const cached = this.bodyCache.get(name)
    if (cached !== undefined) {
      // 刷新 LRU 顺序
      this.bodyCache.delete(name)
      this.bodyCache.set(name, cached)
      return cached
    }
    const raw = await this.deps.files.readText(join(this.skillDir(name), 'SKILL.md')).catch(() => null)
    if (raw === null) {
      this.unavailable.add(name)
      return null
    }
    const body = stripFrontmatter(raw)
    if (!bodySizeOk(body)) {
      this.deps.logger.warn('skills.body_too_large', { name, bytes: Buffer.byteLength(body, 'utf8'), limit: MAX_SKILL_BODY_BYTES })
      return null
    }
    this.bodyCache.set(name, body)
    while (this.bodyCache.size > 32) {
      const oldest = this.bodyCache.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.bodyCache.delete(oldest)
    }
    return body
  }

  /** 宿主 skills provider.get(locator) 适配入口。 */
  async getSkill(locator: unknown): Promise<SkillDefinitionData | undefined> {
    const name =
      typeof locator === 'string'
        ? locator
        : locator && typeof locator === 'object' && typeof (locator as { name?: unknown }).name === 'string'
          ? (locator as { name: string }).name
          : null
    if (!name) return undefined
    const entry = this.byName.get(name)
    if (!entry || this.unavailable.has(name)) return undefined
    const content = await this.readBody(name)
    if (content === null) return undefined
    const dir = this.skillDir(name)
    return {
      name: entry.name,
      description: entry.description,
      invocation: { ...entry.invocation },
      source: 'bundled',
      provider: this.providerName,
      path: join(dir, 'SKILL.md'),
      resourceBase: { kind: 'directory', path: dir },
      metadata: { category: entry.category ?? 'general', playbookCount: entry.playbookCount ?? 0, hasScripts: !!entry.hasScripts },
      content,
    }
  }

  /** PromptPort：读取编译后的技能正文（供 preset persona 使用）。 */
  async readSkillPrompt(name: string): Promise<string | null> {
    if (!this.byName.has(name)) return null
    return this.readBody(name)
  }

  /** 读取 agents/<name>.md（comment-sicko 等 persona 源文件）。 */
  async readAgentPersona(name: string): Promise<{ content: string; description?: string } | null> {
    if (!this.manifest || !Array.isArray(this.manifest.agents)) return null
    const agent = this.manifest.agents.find((a) => a.name === name)
    if (!agent) return null
    const raw = await this.deps.files.readText(join(this.deps.distDir, 'agents', agent.file)).catch(() => null)
    if (raw === null) return null
    const body = stripFrontmatter(raw)
    if (!bodySizeOk(body)) return null
    return { content: body, ...(agent.description ? { description: agent.description } : {}) }
  }

  /** UI 技能目录。 */
  listForUi(): { skills: SkillUiSummary[]; error: string | null; compiledHash: string } {
    const skills: SkillUiSummary[] = []
    if (this.manifest) {
      for (const s of this.manifest.skills) {
        skills.push({
          name: s.name,
          description: s.description,
          category: s.category ?? 'general',
          modelInvocable: s.invocation.modelInvocable,
          userInvocable: s.invocation.userInvocable,
          playbookCount: s.playbookCount ?? 0,
          hasScripts: !!s.hasScripts,
          available: !this.unavailable.has(s.name),
        })
      }
    }
    skills.sort((a, b) => Number(b.modelInvocable) - Number(a.modelInvocable) || a.name.localeCompare(b.name))
    return { skills, error: this.loadError, compiledHash: this.compiledHash }
  }

  /** UI 技能详情（正文预览截断 6000 字符）。 */
  async detailForUi(name: string): Promise<{
    name: string
    description: string
    category: string
    files: string[]
    contentPreview: string
    truncated: boolean
    bytes: number
  } | null> {
    const entry = this.byName.get(name)
    if (!entry) return null
    const content = await this.readBody(name)
    if (content === null) return null
    const cut = truncateBytes(content, 6000, '\n…[truncated]')
    return {
      name: entry.name,
      description: entry.description,
      category: entry.category ?? 'general',
      files: entry.files ?? ['SKILL.md'],
      contentPreview: cut.text,
      truncated: cut.truncated,
      bytes: Buffer.byteLength(content, 'utf8'),
    }
  }
}
