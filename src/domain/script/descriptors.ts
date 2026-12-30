/**
 * 白名单脚本静态描述符（ID、入口、参数 schema 与提示）。
 * 由 registry 重新导出，保持既有导入路径稳定。
 */
import type { ScriptId } from '../../shared/constants.js'

export interface ScriptParamDef {
  name: string
  type: 'string' | 'integer' | 'boolean' | 'path'
  required?: boolean
  description: string
}

export interface ScriptDescriptor {
  id: ScriptId
  title: string
  description: string
  risk: 'read-only' | 'writes-scratch'
  runtime: 'node' | 'sh'
  /** 相对插件根目录的入口；或内置脚本标识 */
  entry: string
  params: readonly ScriptParamDef[]
  hints: readonly string[]
}

export const SCRIPT_DESCRIPTORS: Record<ScriptId, ScriptDescriptor> = {
  'watch-pr': {
    id: 'watch-pr',
    title: 'Watch PR / stack status',
    risk: 'read-only',
    runtime: 'node',
    entry: 'skills/dist/skills/poteto-mode/scripts/watch-pr/cli.ts',
    description: '查询 GitHub PR/stack 状态（只读；默认 --status-only 单次输出，status_only=false 为轮询模式需 background=true）',
    params: [
      { name: 'pr', type: 'integer', description: 'PR 编号（正整数）' },
      { name: 'owner', type: 'string', description: '仓库 owner（默认由 gh/git 推断）' },
      { name: 'repo', type: 'string', description: '仓库名（默认由 gh/git 推断）' },
      { name: 'status_only', type: 'boolean', description: '输出一次状态表后退出（默认 true）；false 进入轮询（需 background=true）' },
      { name: 'pretty', type: 'boolean', description: '人类可读文本输出（默认 JSON）' },
      { name: 'interval_sec', type: 'integer', description: '轮询间隔秒（5–3600，仅 status_only=false 时生效）' },
      { name: 'allow_draft', type: 'boolean', description: '不把 draft 视为合并门禁' },
    ],
    hints: ['需要 GitHub CLI (gh) 已登录，或 GH_TOKEN 环境变量；轮询模式请用 background=true，由 cancel 或超时收敛'],
  },
  'worktree-audit': {
    id: 'worktree-audit',
    title: 'Worktree audit',
    risk: 'read-only',
    runtime: 'sh',
    entry: 'skills/dist/skills/poteto-mode/scripts/worktree-audit.sh',
    description: '审计 git worktree 状态（POSIX sh 脚本）',
    params: [
      { name: 'path', type: 'path', description: '仓库内相对目录（默认会话 cwd）' },
      { name: 'json', type: 'boolean', description: 'JSON 输出（若脚本支持）' },
    ],
    hints: ['Windows 无 sh 时会报 RUNTIME_MISSING；可在 Git Bash/WSL 环境运行'],
  },
  'decision-log': {
    id: 'decision-log',
    title: 'Decision log',
    risk: 'writes-scratch',
    runtime: 'node',
    entry: 'host/script-entries/decision-log.js',
    description: '向 scratch 下的 TSV 决策日志追加一行（自动转义/防公式注入/表头）',
    params: [
      { name: 'file', type: 'string', description: '日志文件名（位于 scratch 目录，默认 decisions.tsv）' },
      { name: 'phase', type: 'string', required: true, description: '阶段/步骤' },
      { name: 'decision', type: 'string', required: true, description: '决策内容' },
      { name: 'why', type: 'string', required: true, description: '原因' },
      { name: 'evidence', type: 'string', required: true, description: '证据/命令/文件' },
      { name: 'result', type: 'string', required: true, description: '结果' },
    ],
    hints: ['日志写入 $DSH_HOME/pstack-plus/scratch（按会话隔离，7 天清理）'],
  },
  'statechart-tla': {
    id: 'statechart-tla',
    title: 'Statechart (TLA+)',
    risk: 'read-only',
    runtime: 'node',
    entry: 'skills/dist/skills/statechart/scripts/statechart.ts',
    description: '用 TLC 校验 TLA+ 模型并输出状态图（产物写入 scratch）',
    params: [
      { name: 'spec', type: 'path', required: true, description: '工作区内 .tla 相对路径' },
      { name: 'config', type: 'path', description: '可选的 .cfg 相对路径' },
      { name: 'view', type: 'path', description: '可选的视图模块 .ts/.mjs 相对路径' },
    ],
    hints: ['首次运行需要 mise 安装 TLC/Java 并有网络；产物输出到 scratch'],
  },
  'statechart-lean': {
    id: 'statechart-lean',
    title: 'Statechart (Lean 4)',
    risk: 'read-only',
    runtime: 'node',
    entry: 'skills/dist/skills/statechart/scripts/statechart.ts',
    description: '展开 Lean 4 定理并输出引理依赖图/证明树（产物写入 scratch）',
    params: [
      { name: 'file', type: 'path', required: true, description: '工作区内 .lean 相对路径' },
      { name: 'theorem', type: 'string', required: true, description: '定理名（完整或唯一后缀）' },
      { name: 'view', type: 'path', description: '可选的视图模块相对路径' },
      { name: 'tactics', type: 'boolean', description: '在证明树中显示原始 tactic' },
    ],
    hints: ['需要 Lean v4.34.1 工具链或 mise；版本不符会退出 2'],
  },
}
