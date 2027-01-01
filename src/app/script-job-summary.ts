/** 脚本任务失败摘要（从 ScriptService 拆出的纯展示逻辑，无 IO、无状态）。 */
import { SCRIPT_OUTPUT_LIMIT_BYTES } from '../shared/constants.js'
import type { ScriptJob } from './script-types.js'

export function summarizeJobFailure(job: ScriptJob): string {
  const tail = job.stderrSummary || job.stdoutSummary
  const first = tail.replace(/\s+/g, ' ').trim().slice(0, 240)
  switch (job.status) {
    case 'timed_out':
      return `超过 ${job.timeoutMs}ms 已终止`
    case 'limit_exceeded':
      return `输出超过 ${Math.floor(SCRIPT_OUTPUT_LIMIT_BYTES / 1024)}KiB 已终止`
    case 'cancelled':
      return '已取消'
    default:
      return `退出码 ${job.exitCode ?? 'null'}${first ? `：${first}` : ''}`
  }
}
