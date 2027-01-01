/** 共享常量：角色、预算、限额与版本口径（零 IO，纯数据）。 */

export const PLUGIN_ID = 'dsh-pstack-plus'
export const PLUGIN_NAME = 'pstack-plus'
export const PLUGIN_VERSION = '0.11.0'
/** 项目仓库与作者入口（静态公开元数据，客户端只读展示/外链跳转，不做网络拉取）。 */
export const PROJECT_OWNER = 'xuanyuanchumo'
export const PROJECT_OWNER_URL = 'https://github.com/xuanyuanchumo'
export const PROJECT_GITHUB_URL = 'https://github.com/xuanyuanchumo/dsh-pstack-plus'
export const PROJECT_RELEASES_URL = 'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases'
export const PROJECT_ISSUES_URL = 'https://github.com/xuanyuanchumo/dsh-pstack-plus/issues'
export const PROJECT_LATEST_TARBALL_URL = 'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz'
export const PROJECT_LICENSE = 'MIT'
export const CONFIG_SCHEMA_VERSION = 2
export const SESSION_SCHEMA_VERSION = 1
export const STORAGE_NS = 'pstack-plus'
/** 宿主最低版本（无上界；版本更高时按能力探测降级，不硬拒） */
export const HOST_FLOOR = '0.3.0-rc.5'
export const API_BASE = '/api/pstack-plus'

export const UPSTREAM_META = {
  version: '0.15.51',
  commit: '8b6f0a1f7f2bb11009816b76701f03ed5ebb56c7',
  repo: 'https://github.com/backnotprop/pstack',
  license: 'MIT',
  author: 'Lauren Tan',
} as const

export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type Effort = (typeof EFFORTS)[number]

export const BUDGETS = ['large', 'medium', 'small'] as const
export type Budget = (typeof BUDGETS)[number]
export const BUDGET_OFFSET: Record<Budget, number> = { large: 0, medium: -1, small: -2 }

export const INHERIT = 'inherit-parent' as const
export const AUTO = 'auto' as const
export type AliasValue = typeof INHERIT | typeof AUTO
export function isAlias(v: unknown): v is AliasValue {
  return v === INHERIT || v === AUTO
}

export interface RoleDef {
  /** 规范键（与上游 settings 文案一致，便于迁移） */
  readonly key: string
  /** 短 ID（稳定、用于日志/指标/CLI 参数） */
  readonly id: string
  readonly slug: string
  readonly panel: boolean
  readonly description: string
  readonly aliases: readonly string[]
}

export const ROLE_DEFS: readonly RoleDef[] = [
  {
    key: 'feature, refactoring',
    id: 'feature-refactoring',
    slug: 'feature',
    panel: false,
    description: '功能实现与重构',
    aliases: ['feature-refactoring', 'feature refactoring', 'feature,refactoring'],
  },
  { key: 'bug-fix', id: 'bug-fix', slug: 'bug-fix', panel: false, description: '缺陷修复', aliases: [] },
  { key: 'perf-issue', id: 'perf-issue', slug: 'perf', panel: false, description: '性能问题', aliases: [] },
  { key: 'hillclimb', id: 'hillclimb', slug: 'hillclimb', panel: false, description: '自主爬坡优化', aliases: [] },
  { key: 'judgment-prose', id: 'judgment-prose', slug: 'prose', panel: false, description: '文案与判断类任务', aliases: [] },
  {
    key: 'arena runners',
    id: 'arena-runners',
    slug: 'arena',
    panel: true,
    description: 'Arena 候选执行者面板',
    aliases: ['arena-runners'],
  },
  {
    key: 'arena cross-judge pool',
    id: 'arena-cross-judge',
    slug: 'judge',
    panel: true,
    description: 'Arena 交叉审判候选池（选 1 名）',
    aliases: ['arena-cross-judge', 'arena cross-judge', 'cross-judge'],
  },
  {
    key: 'swarm workers',
    id: 'swarm-workers',
    slug: 'swarm',
    panel: false,
    description: 'Swarm 默认 worker 模型（单值）',
    aliases: ['swarm-workers', 'swarm'],
  },
  {
    key: 'interrogate reviewers',
    id: 'interrogate-reviewers',
    slug: 'review',
    panel: true,
    description: 'Interrogate 评审面板',
    aliases: ['interrogate-reviewers', 'interrogate'],
  },
]

export const ROLE_KEYS = ROLE_DEFS.map((r) => r.key)
export const PANEL_ROLE_KEYS = ROLE_DEFS.filter((r) => r.panel).map((r) => r.key)
export const CROSS_JUDGE_KEY = 'arena cross-judge pool'
export const MAX_PANEL_ENTRIES = 5
export const MAX_DOC_BYTES = 256 * 1024
export const MAX_STATE_BYTES = 16 * 1024
export const MAX_SKILL_BODY_BYTES = 512 * 1024
export const MAX_SKILL_DESCRIPTION = 1024
export const MAX_PROMPT_CHARS = 1200
/** 委派任务说明最大字符数（与 DelegationService 校验一致）。 */
export const MAX_PROMPT_LEN = 16_000
export const CATALOG_TTL_MS = 30_000
export const CATALOG_PROVIDER_TIMEOUT_MS = 1500
export const CATALOG_TOTAL_TIMEOUT_MS = 3000
export const LOCK_WAIT_MS = 2000
export const LOCK_STALE_MS = 10_000
export const BACKUP_KEEP = 3
export const MAX_DELEGATE_RECORDS = 64
export const MAX_RECENT_ERRORS = 20
export const MAX_LOG_BYTES = 2 * 1024 * 1024
export const MAX_LOG_FILES = 3
export const MAX_LOG_AGE_DAYS = 7
export const MAX_AUDIT_BYTES = 1024 * 1024
export const MAX_METRICS_BYTES = 64 * 1024
export const METRICS_HISTORY_DAYS = 7
export const MAX_SESSION_FILES = 200
export const SCRATCH_TTL_DAYS = 7
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const DEFAULT_CHECKPOINT = { firstTurns: 6, firstUsagePercent: 35, intervalTurns: 4, maxReminders: 8 } as const

export const SCRIPT_IDS = ['watch-pr', 'worktree-audit', 'decision-log', 'statechart-tla', 'statechart-lean'] as const
export type ScriptId = (typeof SCRIPT_IDS)[number]
export const SCRIPT_DEFAULT_TIMEOUT_MS = 120_000
export const SCRIPT_MAX_TIMEOUT_MS = 600_000
export const SCRIPT_OUTPUT_LIMIT_BYTES = 256 * 1024
export const SCRIPT_SUMMARY_BYTES = 8 * 1024
export const SCRIPT_MAX_CONCURRENCY = 2
export const SCRIPT_KILL_GRACE_MS = 2_000
export const SCRIPT_FOREGROUND_MS = 10_000
export const SCRIPT_JOBS_TERMINAL_KEEP = 16
export const SCRIPT_DOCTOR_CACHE_MS = 24 * 60 * 60 * 1000

export const PRESET_IDS = ['poteto-agent', 'comment-sicko', 'pstack-readonly'] as const
export const DELEGATE_PRESET_NAMES = ['general', ...PRESET_IDS] as const

export const MAX_MODES = ['off', 'on'] as const
export type ModeValue = (typeof MAX_MODES)[number]
