/**
 * 插件卸载收敛（19 §生命周期）：先释放宿主面 disposer，再等待业务组件收敛，
 * 最后写 plugin.disposed 日志并通过 ObservabilityService.dispose() 关闭写入闸门并排空落盘。
 * 独立成纯编排函数，保证顺序确定、异常隔离且可单测。
 */
import type { ObservabilityService } from '../app/observability.js'

export interface RuntimeShutdownDeps {
  logger?: ObservabilityService
  disposers: (() => void)[]
  components: { dispose(): Promise<void> | void }[]
}

export async function shutdownRuntime(deps: RuntimeShutdownDeps): Promise<void> {
  for (const d of deps.disposers.splice(0)) {
    try {
      d()
    } catch {
      /* 单个宿主面清理失败不阻断其余清理 */
    }
  }
  await Promise.allSettled(deps.components.map((c) => Promise.resolve().then(() => c.dispose())))
  const logger = deps.logger
  if (!logger) return
  try {
    logger.info('plugin.disposed', {})
  } catch {
    /* ignore */
  }
  try {
    await logger.dispose()
  } catch {
    /* ignore */
  }
}
