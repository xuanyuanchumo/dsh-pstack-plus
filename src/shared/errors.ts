/** 统一错误码表与错误对象（18 号文档 §4.2；文档与单测比对保证不漂移）。 */

export const ERROR_CATALOG = {
  PSTACK_ARG_INVALID: { retryable: false, zh: '请求参数不合法', hint: '查看工具描述并修正参数后重试' },
  PSTACK_CFG_INVALID: { retryable: false, zh: '角色配置不符合 schema', hint: '修正标出的字段；或重置该角色' },
  PSTACK_CFG_LOCKED: { retryable: true, zh: '配置文件正被其他操作占用', hint: '稍后重试；若持续出现请检查是否有残留锁文件' },
  PSTACK_CFG_CONFLICT: { retryable: true, zh: '配置已被其他入口修改', hint: '重读最新配置后再保存（草稿已保留）' },
  PSTACK_CFG_IO: { retryable: true, zh: '配置写入失败', hint: '检查磁盘权限/空间后重试' },
  PSTACK_CFG_CORRUPT: { retryable: false, zh: '配置文件损坏，已隔离并尝试恢复', hint: '查看是否已从备份恢复；必要时执行“修复配置”' },
  PSTACK_CFG_VERSION: { retryable: false, zh: '配置版本高于当前插件支持', hint: '升级 dsh-pstack-plus；当前为只读模式' },
  PSTACK_ROLE_UNKNOWN: { retryable: false, zh: '未知的角色名', hint: '使用 9 个规范角色名之一（见 pstack_roles 输出）' },
  PSTACK_ROUTE_NOT_FOUND: {
    retryable: false,
    zh: '模型路由不在当前目录中',
    hint: '运行 pstack_models 查看可用路由；或改为 inherit-parent',
  },
  PSTACK_ROUTE_INVALID: { retryable: false, zh: '路由格式不合法', hint: '分开填写 provider 与 model，不拼接字符串' },
  PSTACK_EFFORT_UNSUPPORTED: {
    retryable: false,
    zh: '该模型不支持所选 effort（或预算调整后失效）',
    hint: '从模型可用 efforts 中选择，或省略 effort',
  },
  PSTACK_MODEL_POLICY_DENIED: {
    retryable: false,
    zh: '宿主策略不允许使用该模型路由',
    hint: '在宿主设置中开放该模型；或改为 inherit-parent',
  },
  PSTACK_CATALOG_UNAVAILABLE: { retryable: true, zh: '无法读取模型目录', hint: '检查 provider 登录/配置后刷新；已配置角色可先继承父模型' },
  PSTACK_PARENT_ROUTE_UNKNOWN: { retryable: true, zh: '无法确定父会话模型', hint: '使用宿主默认模型继续；检查宿主会话状态' },
  PSTACK_DELEGATE_CAPACITY: { retryable: true, zh: '子代理并发已达上限', hint: '等待现有子代理完成（retryAfterMs）或减少并行' },
  PSTACK_DELEGATE_DEPTH: { retryable: false, zh: '子代理嵌套深度超限', hint: '在父级完成该步骤或提高 max_depth（≤4）' },
  PSTACK_DELEGATE_PRESET_UNAVAILABLE: {
    retryable: false,
    zh: '指定的预置不可用',
    hint: '使用 general / poteto-agent / comment-sicko / pstack-readonly 之一',
  },
  PSTACK_DELEGATE_SPAWN_FAILED: { retryable: true, zh: '启动子代理失败', hint: '查看日志关联 ID；检查宿主状态后重试' },
  PSTACK_DELEGATE_FAILED: { retryable: true, zh: '子代理执行失败', hint: '查看子代理输出/诊断；缩小任务或调整模型后重试' },
  PSTACK_DELEGATE_NOT_FOUND: { retryable: false, zh: '找不到指定的子代理', hint: '用 pstack_status 查看活跃子代理名/会话' },
  PSTACK_DELEGATE_INTERRUPT_DENIED: { retryable: false, zh: '无权中断该子代理', hint: '只能中断本会话派生的子代理' },
  PSTACK_DELEGATE_TIMEOUT: { retryable: true, zh: '子代理执行超时并被中断', hint: '缩小任务范围或增大 timeout_ms 后重试' },
  PSTACK_DELEGATE_CANCELLED: { retryable: true, zh: '子代理已被取消', hint: '需要时重新派发' },
  PSTACK_SCRIPT_UNKNOWN: {
    retryable: false,
    zh: '未知脚本 ID',
    hint: '使用白名单脚本：watch-pr / worktree-audit / decision-log / statechart-tla / statechart-lean',
  },
  PSTACK_SCRIPT_DISABLED: { retryable: false, zh: '脚本执行已在配置中关闭', hint: '在插件配置/设置中开启 scripts.enabled' },
  PSTACK_SCRIPT_ARG_INVALID: { retryable: false, zh: '脚本参数不合法', hint: '按参数 schema 修正；查看 doctor' },
  PSTACK_SCRIPT_CWD_DENIED: {
    retryable: false,
    zh: '工作目录或输入路径超出允许范围',
    hint: '在会话工作区内运行；把输入放进工作区/scratch',
  },
  PSTACK_SCRIPT_RUNTIME_MISSING: {
    retryable: true,
    zh: '缺少运行该脚本所需的工具',
    hint: '按 /pstack-doctor 的提示安装（gh / bun / mise / lean）',
  },
  PSTACK_SCRIPT_TIMEOUT: { retryable: true, zh: '脚本执行超时并已终止', hint: '缩小任务/提高 timeout_ms（≤600000）后重试' },
  PSTACK_SCRIPT_OUTPUT_LIMIT: { retryable: false, zh: '输出超过上限', hint: '缩小范围；结果写入 scratch 文件而非 stdout' },
  PSTACK_SCRIPT_FAILED: { retryable: true, zh: '脚本执行失败', hint: '查看退出码与摘要；必要时运行 doctor' },
  PSTACK_SCRIPT_BUSY: { retryable: true, zh: '脚本并发已满', hint: '等待当前脚本结束（retryAfterMs）或取消旧任务' },
  PSTACK_SCRIPT_CANCELLED: { retryable: true, zh: '脚本已取消', hint: '需要时重新运行' },
  PSTACK_STATE_CORRUPT: { retryable: false, zh: '会话工作流状态损坏，已回退默认', hint: '重新切换模式即可；旧状态已隔离' },
  PSTACK_STATE_IO: { retryable: true, zh: '保存工作流状态失败', hint: '检查磁盘后重试；当前操作不受影响' },
  PSTACK_MODE_UNAVAILABLE: { retryable: false, zh: '当前宿主不支持工作流模式所需的提示通道', hint: '升级宿主或查看 /pstack-doctor' },
  PSTACK_HOST_UNSUPPORTED: { retryable: false, zh: '当前 DSH 宿主版本/能力不满足最低要求', hint: '升级 DSH 到 ≥0.3.0-rc.5' },
  PSTACK_HOST_CAPABILITY_MISSING: {
    retryable: false,
    zh: '当前宿主缺少该功能所需的能力',
    hint: '升级宿主或使用降级入口（/pstack-doctor 查看）',
  },
  PSTACK_SKILL_INVALID: { retryable: false, zh: '技能包清单/内容校验失败', hint: '重新安装插件或运行构建自检' },
  PSTACK_SKILL_NOT_FOUND: { retryable: false, zh: '找不到指定技能', hint: '在技能目录刷新/搜索名称' },
  PSTACK_SKILL_DRIFT: { retryable: false, zh: '技能编译产物与上游锁定不一致', hint: '运行构建/同步脚本；发布前必须修复' },
  PSTACK_INTERNAL: { retryable: true, zh: '内部错误', hint: '复制关联 ID，查看诊断/日志' },
} as const

export type PstackCode = keyof typeof ERROR_CATALOG
export const ERROR_CODES = Object.keys(ERROR_CATALOG) as PstackCode[]

export interface PstackProblem {
  code: PstackCode
  message: string
  hint: string
  retryable: boolean
}

export function problem(code: PstackCode, extra?: string): PstackProblem {
  const e = ERROR_CATALOG[code]
  return { code, message: extra ? `${e.zh}：${extra}` : e.zh, hint: e.hint, retryable: e.retryable }
}

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; code: PstackCode; message: string; hint: string; retryable: boolean; details?: unknown; correlationId?: string }

export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

export function fail<T = never>(code: PstackCode, details?: unknown, extra?: string): Result<T> {
  const p = problem(code, extra)
  return { ok: false, ...p, ...(details === undefined ? {} : { details }) }
}

export class PstackError extends Error {
  readonly code: PstackCode
  readonly details?: unknown
  readonly retryable: boolean
  readonly hint: string
  constructor(code: PstackCode, extra?: string, details?: unknown) {
    const p = problem(code, extra)
    super(p.message)
    this.name = 'PstackError'
    this.code = code
    this.hint = p.hint
    this.retryable = p.retryable
    this.details = details
  }
}

export function fromError(err: unknown, fallback: PstackCode = 'PSTACK_INTERNAL'): Result<never> {
  if (err instanceof PstackError) return fail(err.code, err.details, err.message.replace(/^[^：]*：/, ''))
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    const c = (err as { code: string }).code
    if (c in ERROR_CATALOG) {
      const maybeMsg = (err as unknown as { message?: unknown }).message
      const msg = typeof maybeMsg === 'string' ? maybeMsg : c
      return fail(c as PstackCode, undefined, msg)
    }
  }
  return fail(fallback, undefined, err instanceof Error ? err.message : String(err))
}

export function correlationId(): string {
  const bytes = new Uint8Array(4)
  if (typeof globalThis.crypto?.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes)
  else for (let i = 0; i < 4; i++) bytes[i] = Math.floor(Math.random() * 256)
  let n = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0
  return n.toString(36).padStart(6, '0').slice(0, 8)
}

export function formatFailure(f: { code: string; message: string; hint?: string; correlationId?: string }): string {
  return `[${f.code}] ${f.message}${f.hint ? `\n下一步：${f.hint}` : ''}${f.correlationId ? `\n关联 ID：${f.correlationId}` : ''}`
}
