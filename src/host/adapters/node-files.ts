/** 真实文件系统适配：原子写、追加+滚动、文件锁（wx + 陈旧锁）、目录/realpath。 */
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { DirEntry, FileLockHandle, FilePort, FileStat, RotationOptions } from '../../app/ports.js'

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })

function isEnoent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as NodeJS.ErrnoException).code === 'ENOENT'
}

export class NodeFilePort implements FilePort {
  async readText(path: string): Promise<string | null> {
    try {
      return await fs.readFile(path, 'utf8')
    } catch (e) {
      if (isEnoent(e)) return null
      throw e
    }
  }

  async writeTextAtomic(path: string, text: string): Promise<void> {
    await fs.mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, path)
      try {
        await fs.chmod(path, 0o600)
      } catch {
        /* Windows / 非 POSIX */
      }
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {})
      throw e
    }
  }

  async appendText(path: string, text: string, rotation?: RotationOptions): Promise<void> {
    await fs.mkdir(dirname(path), { recursive: true })
    if (rotation) {
      let size = 0
      try {
        size = (await fs.stat(path)).size
      } catch (e) {
        if (!isEnoent(e)) throw e
      }
      const incoming = Buffer.byteLength(text, 'utf8')
      if (size > 0 && size + incoming > rotation.maxBytes) {
        await this.rotate(path, rotation.maxFiles)
      }
    }
    await fs.appendFile(path, text, { encoding: 'utf8', mode: 0o600 })
  }

  private async rotate(path: string, maxFiles: number): Promise<void> {
    for (let i = maxFiles; i >= 1; i--) {
      const from = i === 1 ? path : `${path}.${i - 1}`
      const to = `${path}.${i}`
      try {
        await fs.rename(from, to)
      } catch (e) {
        if (!isEnoent(e)) {
          if (i === maxFiles) await fs.rm(to, { force: true }).catch(() => {})
        }
      }
    }
  }

  async listDir(path: string): Promise<DirEntry[]> {
    let names: import('node:fs').Dirent[]
    try {
      names = await fs.readdir(path, { withFileTypes: true })
    } catch (e) {
      if (isEnoent(e)) return []
      throw e
    }
    const out: DirEntry[] = []
    for (const d of names) {
      try {
        const st = await fs.stat(join(path, d.name))
        out.push({ name: d.name, isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs })
      } catch {
        /* 条目在读取间隙消失：忽略 */
      }
    }
    return out
  }

  async stat(path: string): Promise<FileStat | null> {
    try {
      const st = await fs.stat(path)
      return { size: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile(), isDirectory: st.isDirectory() }
    } catch (e) {
      if (isEnoent(e)) return null
      throw e
    }
  }

  async remove(path: string): Promise<void> {
    await fs.rm(path, { recursive: true, force: true })
  }

  async mkdirp(path: string): Promise<void> {
    await fs.mkdir(path, { recursive: true })
  }

  async rename(from: string, to: string): Promise<void> {
    await fs.rename(from, to)
  }

  async copyFile(from: string, to: string): Promise<void> {
    await fs.mkdir(dirname(to), { recursive: true })
    await fs.copyFile(from, to)
  }

  async realpath(path: string): Promise<string> {
    return fs.realpath(path)
  }

  async acquireLock(path: string, opts: { timeoutMs: number; staleMs: number; signal?: AbortSignal }): Promise<FileLockHandle> {
    await fs.mkdir(dirname(path), { recursive: true })
    const deadline = Date.now() + opts.timeoutMs
    for (;;) {
      if (opts.signal?.aborted) throw new Error('LOCK_ABORTED')
      try {
        const fh = await fs.open(path, 'wx', 0o600)
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
        } finally {
          await fh.close()
        }
        let released = false
        return {
          release: async (): Promise<void> => {
            if (released) return
            released = true
            try {
              await fs.unlink(path)
            } catch (e) {
              if (!isEnoent(e)) throw e
            }
          },
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        // 陈旧锁：mtime 超过 staleMs
        try {
          const st = await fs.stat(path)
          if (Date.now() - st.mtimeMs > opts.staleMs) {
            await fs.unlink(path).catch(() => {})
            continue
          }
        } catch {
          /* 锁刚释放：立即重试 */ continue
        }
        if (Date.now() >= deadline) throw new Error('LOCK_TIMEOUT')
        await sleep(40 + Math.floor(Math.random() * 40))
      }
    }
  }
}
