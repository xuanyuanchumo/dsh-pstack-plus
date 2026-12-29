/**
 * DoctorService（15 §5）：无副作用只读诊断，单检查聚合；每项带 status/detail/hint/ms。
 * 检查项按系统层（doctor-checks-system）与运行时层（doctor-checks-runtime）拆分；
 * 依赖通过 ToolProbePort 注入，便于宿主与单测替换。
 */
import type { DoctorCheck, DoctorReport } from './ports.js'
import type { DoctorCheckDef, DoctorDeps } from './doctor-types.js'
import { systemChecks } from './doctor-checks-system.js'
import { runtimeChecks } from './doctor-checks-runtime.js'

export type { DoctorCheckDef, DoctorDeps, ToolProbePort, ToolProbeResult, ToolRestrictionReport } from './doctor-types.js'

const ALL_CHECKS: readonly DoctorCheckDef[] = [...systemChecks, ...runtimeChecks]

export class DoctorService {
  constructor(private readonly deps: DoctorDeps) {}

  async run(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = []
    const runCheck = async (def: DoctorCheckDef): Promise<void> => {
      const t0 = this.deps.clock.now()
      try {
        const r = await def.run(this.deps)
        checks.push({ id: def.id, title: def.title, ms: this.deps.clock.now() - t0, ...r })
      } catch (e) {
        checks.push({
          id: def.id,
          title: def.title,
          status: 'fail',
          detail: `检查异常：${e instanceof Error ? e.message : String(e)}`,
          hint: '查看插件日志',
          ms: this.deps.clock.now() - t0,
        })
      }
    }
    for (const def of ALL_CHECKS) await runCheck(def)
    const overall: DoctorReport['overall'] = checks.some((c) => c.status === 'fail')
      ? 'fail'
      : checks.some((c) => c.status === 'warn')
        ? 'degraded'
        : 'ok'
    return {
      overall,
      generatedAt: this.deps.clock.now(),
      host: { version: this.deps.probe.hostVersion, capabilities: { ...this.deps.probe.capabilities }, dshHome: this.deps.paths.home },
      checks,
    }
  }
}
