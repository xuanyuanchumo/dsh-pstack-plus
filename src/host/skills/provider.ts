/** 宿主 skills provider 适配：把编译后的 pstack 技能包（60 个）暴露给 DSH 技能系统。 */
import type { HostSkillService } from '../adapters/types.js'
import type { SkillCatalog } from '../../app/skill-catalog.js'
import { PLUGIN_ID } from '../../shared/constants.js'
import { getService } from '../exec-utils.js'
import { registerEffect, toDisposer } from '../effect.js'

export interface SkillProviderHandle {
  dispose(): void
  registered: boolean
}

export function registerSkillsProvider(
  ctx: unknown,
  skills: SkillCatalog,
  logger: { warn(msg: string, fields?: Record<string, unknown>): void },
  ready?: Promise<unknown>,
): SkillProviderHandle {
  const svc = getService<HostSkillService>(ctx, 'skills')
  if (!svc || typeof svc.registerProvider !== 'function') {
    return { dispose() {}, registered: false }
  }
  try {
    let created = false
    let regError: string | undefined
    const off = registerEffect(
      ctx,
      () => {
        const waitReady = async (): Promise<void> => {
          if (ready) await ready.catch(() => {})
        }
        try {
          const result = svc.registerProvider(() => ({
            name: PLUGIN_ID,
            list: async (): Promise<unknown[]> => {
              await waitReady()
              return skills.candidates() as unknown as unknown[]
            },
            get: async (candidate: unknown): Promise<unknown> => {
              await waitReady()
              return skills.getSkill(candidate) as Promise<unknown>
            },
          }))
          created = true
          return result
        } catch (e) {
          regError = e instanceof Error ? e.message : String(e)
          throw e
        }
      },
      'pstack: skills provider',
    )
    if (!created) {
      logger.warn('skills.provider_register_failed', regError ? { error: regError } : { error: 'registerProvider unavailable' })
      return { dispose() {}, registered: false }
    }
    const d = toDisposer(off)
    return { dispose: d, registered: true }
  } catch (e) {
    logger.warn('skills.provider_register_failed', { error: e instanceof Error ? e.message : String(e) })
    return { dispose() {}, registered: false }
  }
}
