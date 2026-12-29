/**
 * 委派台账与角色标记（10 §3 / 09 §5）：状态机、并发计数、面板/交叉审判标记。
 * 纯逻辑零 IO。标记格式：<!-- psp:v1 <base64url(JSON)> -->
 */
import { MAX_DELEGATE_RECORDS, SESSION_ID_RE } from '../../shared/constants.js'
import type { EffectiveRoute } from '../roles/resolve.js'
import { base64UrlToUtf8, sha256Hex, utf8ToBase64Url } from '../../shared/util.js'

export type DelegateState = 'creating' | 'running' | 'cancelling' | 'done' | 'failed' | 'cancelled'
const TRANSITIONS: Record<DelegateState, readonly DelegateState[]> = {
  creating: ['running', 'failed', 'cancelling', 'cancelled'],
  running: ['done', 'failed', 'cancelling', 'cancelled'],
  cancelling: ['cancelled', 'failed', 'done'],
  done: [],
  failed: [],
  cancelled: [],
}

export function isTerminal(s: DelegateState): boolean {
  return s === 'done' || s === 'failed' || s === 'cancelled'
}

export function canTransition(from: DelegateState, to: DelegateState): boolean {
  return TRANSITIONS[from].includes(to)
}

export function transition(from: DelegateState, to: DelegateState): DelegateState {
  if (from === to) return to
  return canTransition(from, to) ? to : from
}

export function isActiveState(s: DelegateState): boolean {
  return s === 'creating' || s === 'running' || s === 'cancelling'
}

export interface DelegateRecord {
  rid: string
  runId?: string
  childId?: string
  parentSessionId: string
  name: string
  role: string
  panelIndex?: number
  preset?: string
  effort?: string
  provider?: string
  model?: string
  state: DelegateState
  startedAt: number
  endedAt?: number
  stopReason?: string
  summary?: string
  errorCode?: string
  correlationId?: string
}

export interface LedgerInput {
  rid: string
  parentSessionId: string
  name: string
  role: string
  panelIndex?: number
  preset?: string
  route: EffectiveRoute
  now: number
  correlationId?: string
}

export function createRecord(input: LedgerInput): DelegateRecord {
  const route = input.route
  return {
    rid: input.rid,
    parentSessionId: input.parentSessionId,
    name: input.name,
    role: input.role,
    ...(input.panelIndex === undefined ? {} : { panelIndex: input.panelIndex }),
    ...(input.preset ? { preset: input.preset } : {}),
    state: 'creating',
    startedAt: input.now,
    ...(route.kind === 'route' ? { provider: route.provider, model: route.model, ...(route.effort ? { effort: route.effort } : {}) } : {}),
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
  }
}

export function activeCount(records: readonly DelegateRecord[]): number {
  return records.filter((r) => isActiveState(r.state)).length
}

/** 容错清理：移除超过 TTL 的终态记录，按时间裁剪终态直至 ≤ max；活跃记录绝不丢弃。 */
export function pruneRecords(records: readonly DelegateRecord[], now: number, ttlMs: number, max = MAX_DELEGATE_RECORDS): DelegateRecord[] {
  let out = records.filter((r) => !(isTerminal(r.state) && r.endedAt !== undefined && now - r.endedAt > ttlMs))
  const overflow = out.length - max
  if (overflow > 0) {
    const terminalSorted = out.filter((r) => isTerminal(r.state)).sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
    const drop = new Set(terminalSorted.slice(0, Math.min(overflow, terminalSorted.length)).map((r) => r.rid))
    out = out.filter((r) => !drop.has(r.rid))
  }
  return out
}

export function deriveChildName(role: string, prompt: string, activeNames: Iterable<string>, nonce?: string): string {
  const used = new Set(activeNames)
  const digest = sha256Hex(`${role}\n${prompt}\n${nonce ?? ''}`).slice(0, 6)
  const base = `psp-${role
    .replace(/[^a-z0-9]+/gi, '-')
    .toLowerCase()
    .slice(0, 18)}-${digest}`
  if (!used.has(base)) return base
  for (let i = 2; i < 100; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now().toString(36).slice(-4)}`
}

// ── 标记协议（base64url JSON；仅允许 [A-Za-z0-9_-]，会话/运行 id 先做白名单校验） ──

export interface MarkerData {
  v: 1
  sid: string
  rid: string
  role: string
  pi?: number
  eff?: EffectiveRoute[]
}

const MARKER_RE = /<!--\s*psp:v1\s+([A-Za-z0-9_-]+)\s*-->/g

export function encodeMarker(data: MarkerData): string {
  if (!SESSION_ID_RE.test(data.sid) || !/^[A-Za-z0-9_-]{1,64}$/.test(data.rid)) throw new Error('invalid marker ids')
  const payload = { ...data, role: data.role.slice(0, 64) }
  return `<!-- psp:v1 ${utf8ToBase64Url(JSON.stringify(payload))} -->`
}

export function decodeMarkers(text: string): MarkerData[] {
  const out: MarkerData[] = []
  for (const m of text.matchAll(MARKER_RE)) {
    try {
      const raw = JSON.parse(base64UrlToUtf8(m[1])) as Partial<MarkerData>
      if (raw && raw.v === 1 && typeof raw.sid === 'string' && typeof raw.rid === 'string' && typeof raw.role === 'string') {
        out.push({
          v: 1,
          sid: raw.sid,
          rid: raw.rid,
          role: raw.role,
          ...(typeof raw.pi === 'number' ? { pi: raw.pi } : {}),
          ...(Array.isArray(raw.eff) ? { eff: raw.eff.slice(0, 5) as EffectiveRoute[] } : {}),
        })
      }
    } catch {
      /* 容忍损坏/外来标记：忽略 */
    }
  }
  return out
}

export function stripMarkers(text: string): string {
  return text
    .replace(MARKER_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 构造子任务 prompt：首行角色头（含可选面板序号），随后原始提交内容。 */
export function composePrompt(role: string, prompt: string, panelIndex?: number): string {
  const header = `[pstack-plus role: ${role}${panelIndex === undefined ? '' : ` #${panelIndex + 1}`}]`
  const clean = stripMarkers(prompt)
  return `${header}\n\n${clean}`
}

export function summarizeOutput(output: unknown, limit = 500): string | undefined {
  let text: string | undefined
  if (typeof output === 'string') text = output
  else if (Array.isArray(output)) {
    text = output
      .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n')
  } else if (output && typeof output === 'object') {
    const o = output as { text?: unknown; summary?: unknown; output?: unknown }
    if (typeof o.text === 'string') text = o.text
    else if (typeof o.summary === 'string') text = o.summary
    else if (typeof o.output === 'string') text = o.output
    else {
      try {
        text = JSON.stringify(output)
      } catch {
        text = undefined
      }
    }
  }
  if (!text) return undefined
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? oneLine.slice(0, limit) + '…' : oneLine
}
