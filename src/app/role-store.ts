/**
 * RoleStore：models.json 的读取/恢复/迁移写回与串行变更（锁/备份/CAS/隔离/审计）。
 * 仅 RoleService 使用；解析逻辑不在此处。
 */
import { randomBytes } from 'node:crypto'
import { BUDGETS, CONFIG_SCHEMA_VERSION, LOCK_STALE_MS, LOCK_WAIT_MS, MAX_DOC_BYTES, type Budget } from '../shared/constants.js'
import { correlationId, fail, ok, PstackError, type Result } from '../shared/errors.js'
import { nowIso, revisionOf } from '../shared/util.js'
import {
  applyIntent,
  defaultDocument,
  normalizeDocument,
  parseModelsDocument,
  type ModelsDocument,
  type SetupIntent,
} from '../domain/config/schema.js'
import type { RoleEntry } from '../domain/roles/resolve.js'
import type { AppPaths } from './paths.js'
import type { ClockPort, FileLockHandle, FilePort, LoggerPort, Settings } from './ports.js'
import type { ObservabilityService } from './observability.js'
import { backupNameFor, computeRoleDrift, pruneRoleBackups } from './role-store-helpers.js'

export interface LoadedDoc {
  doc: ModelsDocument
  revision: string
  source: 'default' | 'file' | 'backup' | 'recovered'
  readOnly: boolean
  exists: boolean
  fileStat: { mtimeMs: number; size: number } | null
  backupAvailable: boolean
  migratedFrom?: number
  corrupt?: string
}

export interface MutationMeta {
  actor: 'ui' | 'tool' | 'command' | 'system' | 'migration'
  expectedRevision?: string
}

export interface MutationOutcome {
  doc: ModelsDocument
  revision: string
  changed: string[]
  note?: string
}

export class RoleStore {
  private cache: LoadedDoc | null = null
  private lockChain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly deps: {
      files: FilePort
      clock: ClockPort
      paths: AppPaths
      observability: ObservabilityService
      logger: LoggerPort
      settings: () => Settings
    },
  ) {}

  async load(force = false): Promise<LoadedDoc> {
    const stat = await this.deps.files.stat(this.deps.paths.models).catch(() => null)
    const cur = this.cache
    if (
      !force &&
      cur &&
      ((stat === null && cur.fileStat === null) ||
        (stat && cur.fileStat && stat.mtimeMs === cur.fileStat.mtimeMs && stat.size === cur.fileStat.size))
    ) {
      return cur
    }
    return this.loadFresh()
  }

  private async backupStat(): Promise<boolean> {
    const s = await this.deps.files.stat(this.deps.paths.modelsBak).catch(() => null)
    return !!s && s.isFile
  }

  private async loadFresh(): Promise<LoadedDoc> {
    const { files, paths, clock } = this.deps
    const backupAvailable = await this.backupStat()
    const text = await files.readText(paths.models).catch((e) => {
      this.deps.logger.warn('config.read_failed', { error: (e as Error).message })
      return null
    })
    let corrupt: string | undefined
    if (text !== null) {
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > MAX_DOC_BYTES) corrupt = `models.json 超过 ${MAX_DOC_BYTES} 字节上限（${bytes}）`
      else {
        const parsed = parseModelsDocument(text)
        if (parsed.unsupportedVersion !== undefined) {
          const stat = await files.stat(paths.models).catch(() => null)
          const out: LoadedDoc = {
            doc: defaultDocument(),
            revision: revisionOf(defaultDocument()),
            source: 'file',
            readOnly: true,
            exists: true,
            fileStat: stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
            backupAvailable,
            corrupt: `schemaVersion v${parsed.unsupportedVersion} 高于支持的 v${CONFIG_SCHEMA_VERSION}`,
          }
          this.cache = out
          this.deps.observability.recordError('PSTACK_CFG_VERSION', correlationId(), out.corrupt!)
          return out
        }
        if (!parsed.problems.length) {
          const doc = normalizeDocument(parsed.doc)
          const stat = await files.stat(paths.models).catch(() => null)
          const out: LoadedDoc = {
            doc,
            revision: revisionOf(doc),
            source: 'file',
            readOnly: false,
            exists: true,
            fileStat: stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
            backupAvailable,
            ...(parsed.migratedFrom !== undefined ? { migratedFrom: parsed.migratedFrom } : {}),
          }
          this.cache = out
          if (parsed.migratedFrom !== undefined) void this.persistMigration(doc).catch(() => {})
          return out
        }
        corrupt = parsed.problems.map((p) => `${p.path}: ${p.message}`).join('；')
      }
    }
    if (corrupt !== undefined) {
      const corr = correlationId()
      this.deps.observability.recordError('PSTACK_CFG_CORRUPT', corr, corrupt, 'models.json')
      this.deps.logger.error('config.corrupt', { correlationId: corr, detail: corrupt })
      const stamp = nowIso(clock.now()).replace(/[-:.TZ]/g, '')
      const qpath = `${paths.quarantineDir}/models.${stamp}-${corr}.json`
      let quarantined = false
      try {
        await files.mkdirp(paths.quarantineDir)
        await files.rename(paths.models, qpath)
        quarantined = true
      } catch {
        /* 保留原文件 */
      }
      this.deps.observability.audit({
        action: 'config.corrupt_quarantined',
        actor: 'system',
        target: 'models.json',
        ok: quarantined,
        code: 'PSTACK_CFG_CORRUPT',
        correlationId: corr,
      })
    }
    if ((corrupt !== undefined || text === null) && backupAvailable) {
      const bakText = await files.readText(paths.modelsBak).catch(() => null)
      if (bakText) {
        const parsed = parseModelsDocument(bakText)
        if (!parsed.problems.length) {
          const doc = normalizeDocument(parsed.doc)
          try {
            await files.mkdirp(paths.base)
            if (corrupt === undefined || !(await files.stat(paths.models).catch(() => null))) {
              await files.writeTextAtomic(paths.models, JSON.stringify(doc, null, 2) + '\n')
            }
            const stat = await files.stat(paths.models).catch(() => null)
            const out: LoadedDoc = {
              doc,
              revision: revisionOf(doc),
              source: 'backup',
              readOnly: false,
              exists: true,
              fileStat: stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
              backupAvailable,
              ...(corrupt ? { corrupt } : {}),
            }
            this.cache = out
            this.deps.observability.audit({ action: 'config.recovered_from_backup', actor: 'system', target: 'models.json', ok: true })
            return out
          } catch (e) {
            this.deps.logger.warn('config.backup_restore_failed', { error: (e as Error).message })
          }
        }
      }
    }
    const doc = defaultDocument()
    const stat = await files.stat(paths.models).catch(() => null)
    const out: LoadedDoc = {
      doc,
      revision: revisionOf(doc),
      source: corrupt !== undefined ? 'recovered' : 'default',
      readOnly: false,
      exists: false,
      fileStat: stat && corrupt !== undefined ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
      backupAvailable,
      ...(corrupt ? { corrupt } : {}),
    }
    this.cache = out
    return out
  }

  private async persistMigration(doc: ModelsDocument): Promise<void> {
    await this.enqueueMutation(async () => {
      const handle = await this.acquireLock()
      if (!handle) return
      try {
        const next: ModelsDocument = { ...doc, updatedAt: nowIso(this.deps.clock.now()), updatedBy: 'migration' }
        await this.writeWithBackup(next)
        this.deps.observability.audit({
          action: 'config.migrated',
          actor: 'migration',
          target: 'models.json',
          summary: `v1→v${CONFIG_SCHEMA_VERSION}`,
          ok: true,
        })
      } catch (e) {
        this.deps.logger.warn('config.migration_persist_failed', { error: (e as Error).message })
      } finally {
        await handle.release().catch(() => {})
      }
    })
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockChain.then(fn, fn)
    this.lockChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async acquireLock(): Promise<FileLockHandle | null> {
    try {
      await this.deps.files.mkdirp(this.deps.paths.locksDir)
      return await this.deps.files.acquireLock(this.deps.paths.modelsLock, { timeoutMs: LOCK_WAIT_MS, staleMs: LOCK_STALE_MS })
    } catch {
      return null
    }
  }

  private async writeWithBackup(next: ModelsDocument): Promise<string> {
    const { files, paths, clock } = this.deps
    await files.mkdirp(paths.base)
    await files.mkdirp(paths.backupsDir)
    const currentText = await files.readText(paths.models).catch(() => null)
    if (currentText !== null) {
      const bname = backupNameFor(clock.now())
      let target = bname
      if (await files.stat(`${paths.backupsDir}/${target}`).catch(() => null))
        target = bname.replace(/\.json$/, `-${randomBytes(2).toString('hex')}.json`)
      await files.copyFile(paths.models, `${paths.backupsDir}/${target}`).catch((e) => {
        this.deps.logger.warn('config.backup_copy_failed', { error: (e as Error).message })
      })
      await files.copyFile(paths.models, paths.modelsBak).catch(() => {})
      await pruneRoleBackups(files, paths.backupsDir)
    }
    const text = JSON.stringify(next, null, 2) + '\n'
    if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) throw new PstackError('PSTACK_CFG_INVALID', '写入后超过大小上限')
    await files.writeTextAtomic(paths.models, text)
    const stat = await files.stat(paths.models).catch(() => null)
    this.cache = {
      doc: next,
      revision: revisionOf(next),
      source: 'file',
      readOnly: false,
      exists: true,
      fileStat: stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : null,
      backupAvailable: true,
    }
    return this.cache.revision
  }

  async mutate(intent: SetupIntent | { action: 'repair' }, meta: MutationMeta): Promise<Result<MutationOutcome>> {
    return this.enqueueMutation(async () => {
      const corr = correlationId()
      const handle = await this.acquireLock()
      if (!handle) return fail('PSTACK_CFG_LOCKED')
      try {
        const loaded = await this.loadFresh()
        if (loaded.readOnly) return fail('PSTACK_CFG_VERSION', { source: loaded.source }, 'models.json 由更高版本写入，当前为只读')
        if (intent.action === 'repair') {
          if (loaded.source === 'file') {
            return ok({ doc: loaded.doc, revision: loaded.revision, changed: [], note: '配置有效，无需修复' })
          }
          if (loaded.source === 'default') {
            const created: ModelsDocument = { ...loaded.doc, updatedAt: nowIso(this.deps.clock.now()), updatedBy: 'tool' }
            const rev = await this.writeWithBackup(created)
            this.deps.observability.audit({
              action: 'config.repair',
              actor: 'system',
              target: 'models.json',
              ok: true,
              correlationId: corr,
              summary: 'default-created',
            })
            return ok({ doc: created, revision: rev, changed: ['*'], note: '配置不存在，已写入默认配置' })
          }
          const repaired: ModelsDocument = { ...loaded.doc, updatedAt: nowIso(this.deps.clock.now()), updatedBy: 'tool' }
          const rev = await this.writeWithBackup(repaired)
          this.deps.observability.audit({
            action: 'config.repair',
            actor: 'system',
            target: 'models.json',
            ok: true,
            correlationId: corr,
            summary: loaded.source,
          })
          return ok({
            doc: repaired,
            revision: rev,
            changed: ['*'],
            note: loaded.source === 'backup' ? '已从备份恢复' : '配置损坏，已重置为默认',
          })
        }
        const expected = meta.expectedRevision
        if (expected !== undefined && expected !== loaded.revision) {
          this.deps.observability.increment('cfg.conflicts')
          return fail('PSTACK_CFG_CONFLICT', { currentRevision: loaded.revision, expectedRevision: expected }, '请重新加载最新配置后再保存')
        }
        const applied = applyIntent(loaded.doc, intent)
        if (!applied.ok) return applied
        if (!applied.value.changed.length) return ok({ doc: loaded.doc, revision: loaded.revision, changed: [], note: '没有变化' })
        const next = normalizeDocument({
          ...applied.value.doc,
          updatedAt: nowIso(this.deps.clock.now()),
          updatedBy: meta.actor === 'migration' ? 'migration' : meta.actor === 'system' ? 'tool' : meta.actor,
        })
        const rev = await this.writeWithBackup(next)
        const auditAction =
          intent.action === 'reset' ? 'config.reset' : intent.action === 'set_budget' ? 'config.set_budget' : 'config.set_roles'
        this.deps.observability.audit({
          action: auditAction,
          actor: meta.actor,
          target: 'models.json',
          summary: `${intent.action}${intent.action === 'set_roles' || intent.action === 'set_budget' ? ` budget=${next.budget}` : ''}`,
          changed: applied.value.changed,
          ok: true,
          correlationId: corr,
        })
        this.deps.observability.increment('cfg.writes')
        return ok({ doc: next, revision: rev, changed: applied.value.changed })
      } catch (e) {
        this.deps.observability.recordError('PSTACK_CFG_IO', corr, e instanceof Error ? e.message : String(e))
        this.deps.observability.audit({
          action: 'config.write',
          actor: meta.actor,
          target: 'models.json',
          ok: false,
          code: 'PSTACK_CFG_IO',
          correlationId: corr,
        })
        return fail('PSTACK_CFG_IO', undefined, e instanceof Error ? e.message : String(e))
      } finally {
        await handle.release().catch(() => {})
      }
    })
  }

  /** UI 草稿校验：不落盘，返回规范 diff 后的预算/角色漂移。 */
  async previewIntent(intent: SetupIntent): Promise<Result<{ doc: ModelsDocument; changed: string[]; drift: string[] }>> {
    const loaded = await this.load()
    if (loaded.readOnly) return fail('PSTACK_CFG_VERSION', undefined, '当前为只读模式')
    const applied = applyIntent(loaded.doc, intent)
    if (!applied.ok) return applied
    const next = normalizeDocument(applied.value.doc)
    const drift = computeRoleDrift(loaded.doc, next)
    return ok({ doc: next, changed: applied.value.changed, drift })
  }

  /** UI 保存：提交完整草稿并带 expectedRevision 做 CAS；草稿中删除的角色显式置空。 */
  async saveDraft(
    draft: { budget: Budget; roles: Record<string, RoleEntry[]> },
    expectedRevision: string | undefined,
    actor: MutationMeta['actor'],
  ): Promise<Result<MutationOutcome>> {
    const loaded = await this.load()
    const intent: SetupIntent = { action: 'set_roles', roles: { ...draft.roles }, budget: draft.budget }
    for (const existing of Object.keys(loaded.doc.roles)) {
      if (!(existing in intent.roles)) intent.roles[existing] = []
    }
    return this.mutate(intent, { actor, ...(expectedRevision ? { expectedRevision } : {}) })
  }

  invalidateCacheForTest(): void {
    this.cache = null
  }
}

export function isBudget(v: unknown): v is Budget {
  return typeof v === 'string' && (BUDGETS as readonly string[]).includes(v)
}
