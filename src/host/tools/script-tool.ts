/** 白名单脚本工具：pstack_script。 */
import { SCRIPT_DESCRIPTORS, isScriptId } from '../../domain/script/registry.js'
import type { ScriptService } from '../../app/script-service.js'
import type { ScriptJob } from '../../app/script-types.js'
import { sessionCwdOf, sessionIdOf } from '../exec-utils.js'
import { toolFail, toolFailCode, toolOk, type ToolSpec } from './shared.js'

function describeJob(job: ScriptJob): string {
  const exit = job.exitCode !== null ? ` 退出码=${job.exitCode}` : ''
  const dur = job.durationMs !== undefined ? ` 耗时=${job.durationMs}ms` : ''
  const head = `脚本 ${job.scriptId} 状态=${job.status} 任务=${job.jobId}${exit}${dur}${job.truncated ? '（输出已截断）' : ''}`
  const parts = [head]
  if (job.stdoutSummary) parts.push(`stdout:\n${job.stdoutSummary}`)
  if (job.stderrSummary) parts.push(`stderr:\n${job.stderrSummary}`)
  if (job.artifacts?.length) parts.push(`产物：${job.artifacts.map((a) => `${a.name}(${a.bytes}B)`).join(', ')}`)
  if (job.status === 'running') parts.push('任务仍在运行：可再次查询状态或取消（后台任务受并发 2 限制）')
  if (job.errorCode) parts.push(`错误码：${job.errorCode}`)
  return parts.join('\n')
}

export function createScriptTool(deps: { scripts: ScriptService }): ToolSpec[] {
  const script: ToolSpec = {
    name: 'pstack_script',
    description:
      '运行 pstack 编译包内置的白名单脚本（固定 argv、shell=false、限制 cwd/输出/超时、并发 2、可取消）：' +
      'watch-pr（GitHub PR 状态轮询，需 gh 已登录）、worktree-audit（git worktree 审计，需 sh）、' +
      'decision-log（向会话 scratch TSV 追加决策记录，自动转义/防公式注入）、statechart-tla（TLA+ 状态图分析）、' +
      'statechart-lean（Lean 状态图分析，产物写入 scratch/<日期>/<会话>/statechart-<jobId>）。' +
      '参数必须符合各脚本 schema，未知参数会被拒绝。',
    readOnly: false,
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', enum: Object.keys(SCRIPT_DESCRIPTORS), description: '白名单脚本 ID' },
        args: {
          type: 'object',
          description:
            '脚本参数对象（见各脚本 schema；如 watch-pr: owner/repo/pr/status_only，轮询需 status_only=false 且 background=true；decision-log: phase/decision/why/evidence/result/file）',
          additionalProperties: true,
        },
        cwd: { type: 'string', description: '可选：覆盖工作目录（绝对路径，受 scripts.cwdRoots 限制）；默认会话 cwd' },
        timeout_ms: { type: 'number', description: '超时毫秒（1000–600000，默认配置 120000）' },
        background: { type: 'boolean', description: 'true 时后台运行并立即返回 jobId' },
      },
      required: ['script'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const sid = typeof args.script === 'string' && isScriptId(args.script) ? args.script : null
      if (!sid)
        return toolFailCode(
          'PSTACK_SCRIPT_UNKNOWN',
          `未知脚本 "${String(args.script)}"`,
          `允许：${Object.keys(SCRIPT_DESCRIPTORS).join(' / ')}`,
        )
      if (args.args !== undefined && (typeof args.args !== 'object' || args.args === null || Array.isArray(args.args))) {
        return toolFailCode('PSTACK_SCRIPT_ARG_INVALID', 'args 必须是对象', '按脚本参数 schema 传入对象')
      }
      if (args.timeout_ms !== undefined && (typeof args.timeout_ms !== 'number' || !Number.isFinite(args.timeout_ms))) {
        return toolFailCode('PSTACK_SCRIPT_ARG_INVALID', 'timeout_ms 必须是数字', '传入 1000–600000 毫秒')
      }
      const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : sessionCwdOf(exec)
      if (!cwd) return toolFailCode('PSTACK_SCRIPT_CWD_DENIED', '无法确定会话工作目录', '在真实会话中调用，或显式传 cwd')
      const r = await deps.scripts.run({
        script: sid,
        ...(args.args !== undefined ? { args: args.args } : {}),
        cwd,
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms as number } : {}),
        ...(args.background === true ? { background: true } : {}),
        ...(sessionIdOf(exec) ? { sessionId: sessionIdOf(exec)! } : {}),
        ...(exec.signal ? { signal: exec.signal } : {}),
      })
      if (!r.ok) return toolFail(r)
      const { job, pending } = r.value
      return toolOk(describeJob(job), { job, ...(pending ? { pending: true } : {}) })
    },
  }
  return [script]
}
