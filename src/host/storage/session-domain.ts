/** 宿主 storageDomain 适配：以宿主域存储为主，文件侧车由 WorkflowStore 负责镜像/回退。 */
import type { SessionDomainHandle, SessionDomainPort } from '../../app/ports.js'
import { parseWorkflowState, type WorkflowState } from '../../domain/workflow/checkpoint.js'
import { isRecord } from '../../shared/util.js'
import { getService } from '../exec-utils.js'

export const WORKFLOW_DOMAIN_NAME = 'pstack_plus_sessions'
export const WORKFLOW_DOMAIN_VERSION = 1
const TABLE_NAME = 'sessions'

export interface StorageDomainLike {
  open(spec: unknown): Promise<{
    table(name: string): {
      get(key: string): unknown
      put(key: string, value: unknown): Promise<void>
      delete(key: string): Promise<boolean>
    }
    close(): Promise<void>
  }>
}

function parseRecord(raw: unknown): WorkflowState {
  const sid = isRecord(raw) && typeof raw.sessionId === 'string' ? raw.sessionId : ''
  const parsed = parseWorkflowState(raw, sid)
  if (!parsed) throw new Error('invalid pstack workflow state record')
  return parsed
}

export function createWorkflowDomainSpec(): Record<string, unknown> {
  return {
    name: WORKFLOW_DOMAIN_NAME,
    version: WORKFLOW_DOMAIN_VERSION,
    layout: 'per-record',
    invalidRecords: 'backup-and-skip',
    tables: {
      [TABLE_NAME]: {
        valueSchema: { parse: parseRecord },
      },
    },
  }
}

/** 创建端口；宿主未提供 storageDomain.open 时返回 undefined（保持文件侧车）。 */
export function createStorageDomainPort(ctx: unknown): SessionDomainPort | undefined {
  const facility = getService<StorageDomainLike>(ctx, 'storageDomain')
  if (!facility || typeof facility.open !== 'function') return undefined
  return {
    async open(): Promise<SessionDomainHandle> {
      const domain = await facility.open(createWorkflowDomainSpec())
      const table = domain.table(TABLE_NAME)
      return {
        table: {
          get(sessionId: string): WorkflowState | undefined {
            const raw = table.get(sessionId)
            if (raw === undefined) return undefined
            const parsed = parseRecord(raw)
            return parsed.sessionId === sessionId ? parsed : undefined
          },
          put(sessionId: string, state: WorkflowState): Promise<void> {
            return table.put(sessionId, state)
          },
          delete(sessionId: string): Promise<boolean> {
            return table.delete(sessionId)
          },
        },
        close(): Promise<void> {
          return domain.close()
        },
      }
    },
  }
}
