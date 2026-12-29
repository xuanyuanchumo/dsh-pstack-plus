/** 脚本运行器/脚本服务测试共用的假进程、时钟与根路径夹具。 */
import { resolve } from 'node:path'
import { FakeClock } from '../../dist/host/adapters/clock.js'

export const PLUGIN_ROOT = resolve(new URL('../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))

export function makeEmitter() {
  const listeners = new Map()
  return {
    on(ev, cb) {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(cb)
    },
    emit(ev, ...args) {
      for (const cb of listeners.get(ev) ?? []) cb(...args)
    },
  }
}

export class FakeProc {
  constructor() {
    this.spawns = []
    this.kills = 0
  }
  spawn(cmd, argv, opts) {
    const h = {
      pid: 4242,
      cmd,
      argv,
      opts,
      killed: 0,
      _out: makeEmitter(),
      _err: makeEmitter(),
      _ev: makeEmitter(),
      stdout: {
        on: (ev, cb) => {
          h._out.on(ev, cb)
        },
      },
      stderr: {
        on: (ev, cb) => {
          if (ev === 'data') h._err.on(ev, cb)
        },
      },
      on(ev, cb) {
        h._ev.on(ev, cb)
      },
      kill() {},
      out(s) {
        h._out.emit('data', typeof s === 'string' ? new TextEncoder().encode(s) : s)
      },
      err(s) {
        h._err.emit('data', new TextEncoder().encode(s))
      },
      close(code = 0, signal = null) {
        h._ev.emit('close', code, signal)
      },
      fail(err) {
        h._ev.emit('error', err)
      },
    }
    this.spawns.push(h)
    return h
  }
  killTree(proc) {
    this.kills += 1
    proc.killed += 1
    queueMicrotask(() => proc.close(null, 'SIGKILL'))
  }
}

export const baseClock = () => new FakeClock()
export const logger = { debug() {}, info() {}, warn() {}, error() {} }
export const waitTick = () => new Promise((r) => setImmediate(r))
