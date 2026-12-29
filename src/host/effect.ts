/** Cordis 生命周期辅助：统一经 ctx.effect 注册可清理资源，兼容无 effect 的测试 harness。 */
export function registerEffect<T>(ctx: unknown, fn: () => T, label: string): T | undefined {
  const c = ctx as { effect?: (f: () => unknown, l?: string) => unknown } | undefined
  if (c && typeof c.effect === 'function') {
    // Cordis 路径绝不二次执行 fn：effect 抛错（如 fiber 已销毁、路由重名）按注册失败处理，避免泄漏半注册状态。
    try {
      return c.effect(fn, label) as T
    } catch {
      return undefined
    }
  }
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 注册返回 disposer 的函数，并包一层幂等保护（重复 dispose 不报错）。 */
export function idempotent(dispose: unknown): () => void {
  let done = false
  return () => {
    if (done) return
    done = true
    if (typeof dispose === 'function') {
      try {
        const r = (dispose as () => unknown)()
        if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => {})
      } catch {
        /* ignore */
      }
    }
  }
}

/** 包装订阅/监听返回值为 disposer，用于 ctx.effect 内返回清理函数。 */
export function toDisposer(off: unknown): () => void {
  if (typeof off === 'function') return idempotent(off)
  if (off && typeof (off as { dispose?: unknown }).dispose === 'function') {
    return idempotent(() => (off as { dispose: () => unknown }).dispose())
  }
  return () => {}
}
