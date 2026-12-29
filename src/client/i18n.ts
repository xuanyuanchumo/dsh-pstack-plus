/** 轻量内置 i18n：zh 默认，en 回退；不依赖宿主 locale 服务（存在时优先采用 navigator 语言）。 */
export type Locale = 'zh' | 'en'

const zh = {
  title: 'pstack+',
  subtitle: '角色路由 · 工作流 · 技能 · 诊断',
  tabOverview: '总览', tabRoles: '角色模型', tabSkills: '技能目录', tabDoctor: '诊断维护',
  loading: '加载中…', retry: '重试', refresh: '刷新', cancel: '取消', save: '保存', saved: '已保存', reset: '重置', confirm: '确认',
  enabled: '已启用', disabled: '已停用', ok: '正常', warn: '注意', fail: '异常', degraded: '降级', unknown: '未知',
  budget: '预算档位', large: 'large（不降档）', medium: 'medium（-1 effort）', small: 'small（-2 effort）',
  workflowTitle: '工作流提醒', workflowSession: '会话 ID', workflowOn: '开启', workflowOff: '关闭', workflowCompact: '压缩后重置',
  rolesTitle: '9 个规范角色', rolesModel: '模型路由', rolesConfigured: '已配置', rolesReadOnly: '配置只读（由更高版本写入）',
  addEntry: '添加条目', remove: '移除', inherit: '继承父会话', auto: 'auto（等同继承）', custom: '指定路由',
  overviewTitle: '运行总览', skillsTitle: '技能目录', skillsSearch: '搜索名称/描述…', skillsModelOnly: '仅模型可调用',
  doctorTitle: '诊断与维护', runDoctor: '重新诊断', repairConfig: '修复配置', cleanup: '清理 >7 天 scratch',
  logsTitle: '最近日志', errorsTitle: '最近错误', jobsTitle: '脚本任务', metricsTitle: '计数指标',
  noData: '暂无数据', empty: '没有匹配项', copy: '复制', copied: '已复制', close: '关闭',
  confirmResetAll: '将全部角色重置为 inherit-parent 并恢复 large 预算，继续？', confirmResetRole: '重置该角色？',
  confirmRepair: '尝试从备份恢复或重置损坏的配置？', conflictHint: '配置已被其他入口修改，已刷新最新配置，请重试保存。',
  modeChip: '工作流', modeLoading: '读取…', modeOnShort: '已开启', modeOffShort: '已关闭',
  modeUnavailable: '工作流未启用（workflow.enabled=false）', modeFailed: '状态同步失败',
  modeToggleOn: '点击关闭工作流模式（恢复原生委派工具）', modeToggleOff: '点击开启工作流模式（收拢原生委派工具）',
  settingsClose: '关闭设置分区',
} as const

type Key = keyof typeof zh

const en: Record<Key, string> = {
  title: 'pstack+', subtitle: 'Role routing · Workflow · Skills · Doctor',
  tabOverview: 'Overview', tabRoles: 'Roles & Models', tabSkills: 'Skills', tabDoctor: 'Doctor',
  loading: 'Loading…', retry: 'Retry', refresh: 'Refresh', cancel: 'Cancel', save: 'Save', saved: 'Saved', reset: 'Reset', confirm: 'Confirm',
  enabled: 'Enabled', disabled: 'Disabled', ok: 'OK', warn: 'Warn', fail: 'Fail', degraded: 'Degraded', unknown: 'Unknown',
  budget: 'Budget', large: 'large (+0 effort)', medium: 'medium (-1 effort)', small: 'small (-2 effort)',
  workflowTitle: 'Workflow reminder', workflowSession: 'Session ID', workflowOn: 'Turn on', workflowOff: 'Turn off', workflowCompact: 'Reset after compact',
  rolesTitle: '9 canonical roles', rolesModel: 'Model route', rolesConfigured: 'Configured', rolesReadOnly: 'Read-only config (written by a newer version)',
  addEntry: 'Add entry', remove: 'Remove', inherit: 'Inherit parent', auto: 'auto (inherit)', custom: 'Custom route',
  overviewTitle: 'Overview', skillsTitle: 'Skill catalog', skillsSearch: 'Search name/description…', skillsModelOnly: 'Model-invocable only',
  doctorTitle: 'Doctor & maintenance', runDoctor: 'Run doctor', repairConfig: 'Repair config', cleanup: 'Clean scratch >7 days',
  logsTitle: 'Recent logs', errorsTitle: 'Recent errors', jobsTitle: 'Script jobs', metricsTitle: 'Metrics',
  noData: 'No data', empty: 'No matches', copy: 'Copy', copied: 'Copied', close: 'Close',
  confirmResetAll: 'Reset all roles to inherit-parent and budget to large?', confirmResetRole: 'Reset this role?',
  confirmRepair: 'Try restoring from backup or resetting a corrupt config?', conflictHint: 'Config changed elsewhere — refreshed latest; please retry saving.',
  modeChip: 'Workflow', modeLoading: 'Loading…', modeOnShort: 'On', modeOffShort: 'Off',
  modeUnavailable: 'Workflow is disabled (workflow.enabled=false)', modeFailed: 'Status sync failed',
  modeToggleOn: 'Turn off workflow mode (restore native delegation tools)', modeToggleOff: 'Turn on workflow mode (restrict native delegation tools)',
  settingsClose: 'Close settings section',
}

export function detectLocale(): Locale {
  try {
    const lang = (typeof navigator !== 'undefined' && navigator.language) || 'zh'
    return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  } catch { return 'zh' }
}

export type TFunc = (key: Key) => string
export function makeT(locale: Locale): TFunc {
  const dict = locale === 'en' ? en : zh
  return (k) => dict[k] ?? k
}