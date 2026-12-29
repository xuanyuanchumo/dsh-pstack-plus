/** 真实时钟与定时器适配（唯一允许直接调用 setTimeout/setInterval 的源码位置，ADR-007）。 */
import type { ClockPort } from '../../app/ports.js'

export class SystemClock implements ClockPort {
  now(): number {
    return Date.now()
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const t = setTimeout(fn, Math.max(0, Math.floor(ms)))
    t.unref?.()
    let cancelled = false
    return () => {
      if (cancelled) return
      cancelled = true
      clearTimeout(t)
    }
  }

  setInterval(fn: () => void, ms: number): () => void {
    const t = setInterval(fn, Math.max(1, Math.floor(ms)))
    t.unref?.()
    let cancelled = false
    return () => {
      if (cancelled) return
      cancelled = true
      clearInterval(t)
    }
  }
}

/** 测试用可控时钟：手动推进时间并触发到期定时器（零真实等待）。 */
export class FakeClock implements ClockPort {
  private current: number
  private seq = 0
  private readonly jobs = new Map<number, { at: number; every?: number; fn: () => void }>()
  constructor(start = 1_700_000_000_000) {
    this.current = start
  }
  now(): number {
    return this.current
  }
  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.seq
    this.jobs.set(id, { at: this.current + Math.max(0, ms), fn })
    return () => {
      this.jobs.delete(id)
    }
  }
  setInterval(fn: () => void, ms: number): () => void {
    const id = ++this.seq
    const every = Math.max(1, ms)
    this.jobs.set(id, { at: this.current + every, every, fn })
    return () => {
      this.jobs.delete(id)
    }
  }
  /** 推进 ms 并同步触发到期任务（回调内可再注册任务）。 */
  advance(ms: number): void {
    const target = this.current + Math.max(0, ms)
    for (;;) {
      let nextId: number | null = null
      let nextAt = Infinity
      for (const [id, job] of this.jobs) {
        if (job.at <= target && job.at < nextAt) {
          nextAt = job.at
          nextId = id
        }
      }
      if (nextId === null) break
      const job = this.jobs.get(nextId)!
      this.current = job.at
      if (job.every !== undefined) job.at = this.current + job.every
      else this.jobs.delete(nextId)
      try {
        job.fn()
      } catch {
        /* 测试中忽略回调异常，保持推进 */
      }
    }
    this.current = target
  }
  pending(): number {
    return this.jobs.size
  }
}
