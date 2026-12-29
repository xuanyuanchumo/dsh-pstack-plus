/** 数据目录布局（10 §1）：全部落在 $DSH_HOME/pstack-plus 下；app 层只拼路径。 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export interface AppPaths {
  home: string
  base: string
  models: string
  modelsBak: string
  modelsLock: string
  backupsDir: string
  locksDir: string
  sessionsDir: string
  logsDir: string
  logFile: string
  metricsFile: string
  auditFile: string
  scratchDir: string
  quarantineDir: string
}

export function createPaths(dshHome: string): AppPaths {
  const base = join(dshHome, 'pstack-plus')
  const logsDir = join(base, 'logs')
  return {
    home: dshHome,
    base,
    models: join(base, 'models.json'),
    modelsBak: join(base, 'models.json.bak'),
    modelsLock: join(base, 'locks', 'models.lock'),
    backupsDir: join(base, 'backups'),
    locksDir: join(base, 'locks'),
    sessionsDir: join(base, 'sessions'),
    logsDir,
    logFile: join(logsDir, 'plugin.log'),
    metricsFile: join(base, 'metrics.json'),
    auditFile: join(base, 'audit.jsonl'),
    scratchDir: join(base, 'scratch'),
    quarantineDir: join(base, 'quarantine'),
  }
}

export function sessionFilePath(paths: AppPaths, safeStem: string): string {
  return join(paths.sessionsDir, `${safeStem}.json`)
}

export function isInsideDir(base: string, candidate: string): boolean {
  const b = resolve(base)
  const c = resolve(candidate)
  return c === b || c.startsWith(b + sep)
}

export function relPosix(from: string, to: string): string {
  return relative(from, to).split(sep).join('/')
}

export function baseName(p: string): string {
  return basename(p)
}
export function dirName(p: string): string {
  return dirname(p)
}
export function joinPath(...parts: string[]): string {
  return join(...parts)
}
export function resolvePath(...parts: string[]): string {
  return resolve(...parts)
}
export function isAbs(p: string): boolean {
  return isAbsolute(p)
}
