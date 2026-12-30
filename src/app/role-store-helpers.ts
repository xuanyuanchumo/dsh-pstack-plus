/**
 * RoleStore 辅助：备份命名/清理、草稿漂移计算与带备份的原子写盘（无状态、可独立测试）。
 */
import { randomBytes } from 'node:crypto'
import { BACKUP_KEEP, LOCK_STALE_MS, LOCK_WAIT_MS, MAX_DOC_BYTES, ROLE_DEFS, type Budget } from '../shared/constants.js'
import { PstackError } from '../shared/errors.js'
import { revisionOf } from '../shared/util.js'
import type { ModelsDocument, SetupIntent } from '../domain/config/schema.js'
import type { RoleEntry } from '../domain/roles/resolve.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FileLockHandle, FilePort, LoggerPort } from './ports.js'

export interface RoleDraftInput {
  budget: Budget
  roles: Record<string, RoleEntry[]>
}

/** 把 UI 提交的完整草稿转成 set_roles 意图：草稿中删除的既有角色显式置空。 */
export function buildDraftIntent(current: ModelsDocument, draft: RoleDraftInput): SetupIntent {
  const intent: SetupIntent = { action: 'set_roles', roles: { ...draft.roles }, budget: draft.budget }
  for (const existing of Object.keys(current.roles)) {
    if (!(existing in intent.roles)) intent.roles[existing] = []
  }
  return intent
}

export async function acquireRoleStoreLock(files: FilePort, paths: AppPaths): Promise<FileLockHandle | null> {
  try {
    await files.mkdirp(paths.locksDir)
    return await files.acquireLock(paths.modelsLock, { timeoutMs: LOCK_WAIT_MS, staleMs: LOCK_STALE_MS })
  } catch {
    return null
  }
}

const BACKUP_RE = /^models\.[0-9T]+(?:-[a-z0-9]+)?\.json$/

export function backupNameFor(now: number): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.(\d+)Z$/, '$1')
  return `models.${stamp}.json`
}

export async function pruneRoleBackups(files: FilePort, backupsDir: string): Promise<void> {
  try {
    const entries = await files.listDir(backupsDir)
    const names = entries
      .filter((e) => e.isFile && BACKUP_RE.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()
    for (const old of names.slice(BACKUP_KEEP)) await files.remove(`${backupsDir}/${old}`).catch(() => {})
  } catch {
    /* 忽略清理失败 */
  }
}

export function computeRoleDrift(current: ModelsDocument, next: ModelsDocument): string[] {
  const drift: string[] = []
  if (next.budget !== current.budget) drift.push(`budget: ${current.budget} → ${next.budget}`)
  for (const def of ROLE_DEFS) {
    const a = JSON.stringify(current.roles[def.key]?.entries ?? [])
    const b = JSON.stringify(next.roles[def.key]?.entries ?? [])
    if (a !== b) drift.push(`roles.${def.key}: ${a} → ${b}`)
  }
  return drift
}

export interface RoleDocumentWriteDeps {
  files: FilePort
  logger: LoggerPort
  paths: AppPaths
  clock: ClockPort
}

export interface RoleDocumentWriteResult {
  revision: string
  fileStat: { mtimeMs: number; size: number } | null
  backupAvailable: boolean
}

/**
 * 原子写入 models.json：写前把旧文件归档到 backups/ 与 models.json.bak，再原子替换。
 * backupAvailable 以 models.json.bak 真实存在为准，避免 UI/诊断误报可用备份。
 */
export async function writeRoleDocumentWithBackup(deps: RoleDocumentWriteDeps, next: ModelsDocument): Promise<RoleDocumentWriteResult> {
  const { files, paths, clock } = deps
  await files.mkdirp(paths.base)
  await files.mkdirp(paths.backupsDir)
  const currentText = await files.readText(paths.models).catch(() => null)
  let backupAvailable = false
  if (currentText !== null) {
    const bname = backupNameFor(clock.now())
    let target = bname
    if (await files.stat(`${paths.backupsDir}/${target}`).catch(() => null))
      target = bname.replace(/\.json$/, `-${randomBytes(2).toString('hex')}.json`)
    await files.copyFile(paths.models, `${paths.backupsDir}/${target}`).catch((e) => {
      deps.logger.warn('config.backup_copy_failed', { error: (e as Error).message })
    })
    await files.copyFile(paths.models, paths.modelsBak).catch(() => {})
    await pruneRoleBackups(files, paths.backupsDir)
    backupAvailable = !!(await files.stat(paths.modelsBak).catch(() => null))?.isFile
  }
  const text = JSON.stringify(next, null, 2) + '\n'
  if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) throw new PstackError('PSTACK_CFG_INVALID', '写入后超过大小上限')
  await files.writeTextAtomic(paths.models, text)
  const stat = await files.stat(paths.models).catch(() => null)
  return {
    revision: revisionOf(next),
    fileStat: stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
    backupAvailable,
  }
}
