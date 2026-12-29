/**
 * RoleStore 纯辅助：备份命名/清理与草稿漂移计算（无状态、可独立测试）。
 */
import { BACKUP_KEEP, ROLE_DEFS } from '../shared/constants.js'
import type { ModelsDocument } from '../domain/config/schema.js'
import type { FilePort } from './ports.js'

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
