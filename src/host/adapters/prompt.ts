/**
 * PromptPort / 委派预设 Persona 适配（ADR-010）。
 * 当宿主 provider 不支持 agentPreset（如 0.3.0-rc.5 fork provider）或宿主未注册同名原生预设时，
 * 把 poteto-agent / comment-sicko / pstack-readonly 转为受控 prompt 前缀（等价 persona 注入），
 * 不替换宿主预设组合（避免丢失 standard 工具集），也不注入任何未编译的外部文件内容；
 * 原生预设就绪时由 HostSubagentAdapter 直接传 agentPreset 并跳过本前缀。
 */
import type { PromptPort } from '../../app/ports.js'
import type { SkillCatalog } from '../../app/skill-catalog.js'
import type { LoggerPort } from '../../app/ports.js'

export const DELEGATE_PRESETS = ['general', 'poteto-agent', 'comment-sicko', 'pstack-readonly'] as const

const READONLY_PREFIX = [
  'You are running in pstack-readonly preset: investigate and report only.',
  'Do NOT modify files, do NOT run commands that write to disk or the network unless explicitly read-only,',
  'do NOT create commits, and base every conclusion on verifiable evidence.',
].join(' ')

const COMMENT_SICKO_FALLBACK = [
  'You are a ruthless code reviewer who hates comments that restate code, stale TODOs, commented-out code and workaround hacks.',
  'Delete such comments, flag workaround code, and only keep comments that explain non-obvious intent or constraints.',
].join(' ')

const POTETO_AGENT_FALLBACK = [
  'You are a poteto-agent delegate: focus on the assigned task, follow repository conventions, verify your changes, and report concrete files/commands/results.',
].join(' ')

/** 解析并应用预设前缀；失败降级为原 prompt（不阻塞派发）。 */
export async function applyPresetPrefix(
  preset: string,
  prompt: string,
  promptPort: PromptPort,
  logger?: LoggerPort,
): Promise<{ prompt: string; applied: string; fallback: boolean }> {
  if (!preset || preset === 'general') return { prompt, applied: 'general', fallback: false }
  try {
    if (preset === 'pstack-readonly') {
      return { prompt: `${READONLY_PREFIX}\n\n---\n\n${prompt}`, applied: 'pstack-readonly', fallback: false }
    }
    if (preset === 'comment-sicko') {
      const persona = await loadCommentSicko(promptPort)
      if (persona) return { prompt: `${persona}\n\n---\n\n${prompt}`, applied: 'comment-sicko', fallback: false }
      return { prompt: `${COMMENT_SICKO_FALLBACK}\n\n---\n\n${prompt}`, applied: 'comment-sicko', fallback: true }
    }
    if (preset === 'poteto-agent') {
      const agentPersona = await loadPotetoAgent(promptPort)
      const skill = await promptPort.readSkillPrompt('poteto-mode').catch(() => null)
      const head = agentPersona ?? POTETO_AGENT_FALLBACK
      const prefix = skill ? `${head}\n\n---\n\n[poteto-mode skill reference]\n${skill}` : head
      return { prompt: `${prefix}\n\n---\n\n${prompt}`, applied: 'poteto-agent', fallback: !agentPersona && !skill }
    }
  } catch (e) {
    logger?.warn('preset.apply_failed', { preset, error: e instanceof Error ? e.message : String(e) })
  }
  return { prompt, applied: 'general', fallback: true }
}

async function loadCommentSicko(port: PromptPort): Promise<string | null> {
  const fn = (port as PromptPort & { readAgentPersona?: (n: string) => Promise<{ content: string } | null> }).readAgentPersona
  if (typeof fn === 'function') {
    const a = await fn.call(port, 'comment-sicko').catch(() => null)
    if (a?.content) return a.content
  }
  return null
}

async function loadPotetoAgent(port: PromptPort): Promise<string | null> {
  const fn = (port as PromptPort & { readAgentPersona?: (n: string) => Promise<{ content: string } | null> }).readAgentPersona
  if (typeof fn === 'function') {
    const a = await fn.call(port, 'poteto-agent').catch(() => null)
    if (a?.content) return a.content
  }
  return null
}

/** 适配 SkillCatalog 为 PromptPort（并默认把预设列表同步给 probe）。 */
export function createPromptPort(skills: SkillCatalog): PromptPort {
  return {
    readSkillPrompt: (name: string) => skills.readSkillPrompt(name),
  }
}
