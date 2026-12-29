/** 子进程适配（ProcessPort）：spawn + 进程树终止。唯一直接使用 node:child_process 的源码位置之一。 */
import { spawn, execFile } from 'node:child_process'
import type { ProcessHandle, ProcessPort } from '../../app/ports.js'
import type { Readable } from 'node:stream'

class HostProcessHandle implements ProcessHandle {
  constructor(readonly child: ReturnType<typeof spawn>) {}

  get pid(): number | undefined {
    return this.child.pid
  }
  get stdout(): { on(event: 'data', cb: (chunk: Uint8Array) => void): void } | null {
    return this.child.stdout
      ? {
          on: (ev, cb) => {
            ;(this.child.stdout as Readable).on(ev, (d: Buffer | string) => cb(typeof d === 'string' ? Buffer.from(d) : d))
          },
        }
      : null
  }
  get stderr(): { on(event: 'data', cb: (chunk: Uint8Array) => void): void } | null {
    return this.child.stderr
      ? {
          on: (ev, cb) => {
            ;(this.child.stderr as Readable).on(ev, (d: Buffer | string) => cb(typeof d === 'string' ? Buffer.from(d) : d))
          },
        }
      : null
  }
  on(event: 'error', cb: (err: Error) => void): void
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): void
  on(event: 'error' | 'close', cb: ((err: Error) => void) | ((code: number | null, signal: string | null) => void)): void {
    if (event === 'error') this.child.on('error', cb as (err: Error) => void)
    else this.child.on('close', cb as (code: number | null, signal: string | null) => void)
  }
  kill(signal?: string): void {
    try {
      this.child.kill(signal as NodeJS.Signals | undefined)
    } catch {
      /* already exited */
    }
  }
}

export class HostProcessPort implements ProcessPort {
  spawn(
    cmd: string,
    argv: string[],
    opts: { cwd: string; env: Record<string, string | undefined>; detached?: boolean; windowsHide?: boolean },
  ): ProcessHandle {
    const child = spawn(cmd, argv, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      windowsHide: opts.windowsHide ?? true,
      detached: opts.detached ?? process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return new HostProcessHandle(child)
  }

  killTree(proc: ProcessHandle): void {
    const pid = proc.pid
    if (!pid) {
      proc.kill()
      return
    }
    if (process.platform === 'win32') {
      // Windows：taskkill /T /F 终止整棵进程树（node 脚本可能派生子进程）
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () => {
          /* ignore */
        })
      } catch {
        try {
          proc.kill()
        } catch {
          /* ignore */
        }
      }
      return
    }
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        proc.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    const t = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }
    }, 1200)
    t.unref?.()
    // 进程在宽限期内正常退出时取消 SIGKILL，避免 1.2s 后向可能被复用的 PID 组发信号。
    if (proc instanceof HostProcessHandle) {
      try {
        proc.child.once('close', () => clearTimeout(t))
      } catch {
        /* ignore */
      }
    }
  }
}
