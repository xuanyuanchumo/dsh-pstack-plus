import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { fakeCtx } from './helpers/host-fakes.mjs'

const { registerSkillsProvider } = await import(new URL('../dist/host/skills/provider.js', import.meta.url).href)
const { registerCommands } = await import(new URL('../dist/host/commands/index.js', import.meta.url).href)
test('skills provider: 注册 factory、等待 ready、透传 candidates/getSkill、清理与失败处理', async () => {
  let factory = null
  let registerOffCalled = 0
  const svc = {
    registerProvider(f) {
      factory = f
      return () => {
        registerOffCalled++
      }
    },
  }
  const c = fakeCtx({ skills: svc })
  const candidates = [{ name: 'a', description: 'A' }]
  const catalog = {
    candidates: () => candidates,
    getSkill: async (cand) => ({ name: cand.name, content: '# A' }),
  }
  let releaseReady
  const ready = new Promise((r) => {
    releaseReady = r
  })
  const logger = { warn: () => {} }
  const h = registerSkillsProvider(c.ctx, catalog, logger, ready)
  assert.equal(h.registered, true)
  assert.equal(typeof factory, 'function')
  const provider = factory({ signal: new AbortController().signal, invalidate() {} })
  assert.equal(provider.name, 'dsh-pstack-plus')
  let done = false
  const listP = provider.list({}).then((v) => {
    done = true
    return v
  })
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(done, false, 'list 等待 skills.init ready')
  releaseReady()
  assert.deepEqual(await listP, candidates)
  assert.deepEqual(await provider.get({ name: 'a' }), { name: 'a', content: '# A' })
  h.dispose()
  assert.equal(registerOffCalled, 1)
  h.dispose()
  assert.equal(registerOffCalled, 1, 'dispose 幂等')

  // 服务缺失
  const miss = registerSkillsProvider(fakeCtx({}).ctx, catalog, logger)
  assert.equal(miss.registered, false)
  miss.dispose()
  // registerProvider 抛错 → 降级 registered=false + 日志
  const warns = []
  const throwing = fakeCtx({
    skills: {
      registerProvider() {
        throw new Error('nope')
      },
    },
  })
  const bad = registerSkillsProvider(throwing.ctx, catalog, { warn: (m) => warns.push(m) })
  assert.equal(bad.registered, false)
  assert.deepEqual(warns, ['skills.provider_register_failed'])
})

function makeCommandsHarness(opts = {}) {
  const defs = new Map()
  const services = {
    commands: {
      register(def) {
        if (defs.has(def.name)) throw new Error('dup')
        defs.set(def.name, def)
        return () => {
          defs.delete(def.name)
        }
      },
    },
  }
  const c = fakeCtx(services)
  const wfCalls = []
  const wf = {
    status: async () => ({ state: { mode: 'on', remindersUsed: 2, lastReminderTurn: 3, compactPending: false } }),
    setMode: async (sid, m) => {
      wfCalls.push(['setMode', sid, m])
      return { ok: true, value: { mode: m, state: { mode: m, remindersUsed: 0, compactPending: false } } }
    },
    resetForCompact: async (sid) => {
      wfCalls.push(['reset', sid])
      return { ok: true, value: { mode: 'on', remindersUsed: 0, pending: true } }
    },
  }
  const roles = {
    resolveAll: async () => ({
      budget: 'large',
      policyMode: 'all',
      catalogOk: true,
      roles: [{ role: 'feature', selectedIndex: 0, effective: ['p/m @medium'], via: 'config', degraded: false, problems: [] }],
    }),
    resolve: async (role) => {
      if (role === 'feature') {
        return {
          ok: true,
          value: {
            role: 'feature',
            def: { panel: false },
            configuredText: 'p/m',
            pickedIndex: 0,
            resolution: {
              configured: { provider: 'p', model: 'm' },
              effective: [{ kind: 'concrete', provider: 'p', model: 'm', effort: 'medium' }],
              via: 'config',
              degraded: false,
              budget: 'large',
              problems: [],
            },
            effectiveSummary: 'p/m @medium',
          },
        }
      }
      return { ok: false, code: 'PSTACK_ROLE_UNKNOWN', message: 'unknown role', hint: 'use /pstack-roles' }
    },
    snapshotInfo: async () => ({
      budget: 'large',
      source: 'default',
      revision: 'rev1',
      readOnly: false,
      doc: { roles: {} },
      backupAvailable: false,
      lastCorruption: null,
    }),
  }
  const doctor = {
    run: async () => ({
      overall: 'ok',
      host: { version: '0.3.0-rc.5' },
      checks: [
        { status: 'ok', title: '宿主', detail: 'fine' },
        { status: 'warn', title: '脚本', detail: 'no sh', hint: 'install sh' },
      ],
    }),
  }
  const delegation = {
    list: () => ({
      active: [{ rid: 'r1', name: 'w1', role: 'feature', state: 'running' }],
      recent: [{ rid: 'r0', name: 'w0', role: 'bug-fix', state: 'done', errorCode: 'E' }],
    }),
  }
  const scripts = { listJobs: () => [{ scriptId: 'decision-log', status: 'succeeded', jobId: 'j1' }] }
  const catalog = {
    resolvePolicy: async () => ({ mode: 'all', defaultRoute: null }),
    snapshot: async () => ({ ok: true, providers: [{ status: 'ok', models: [{}, {}] }], errors: [] }),
  }
  const settings = () => ({
    skillsEnabled: true,
    skillsRank: 600,
    rolesEnabled: true,
    delegate: { enabled: true, maxActivePerParent: 6, maxDepth: 2, defaultAgentPreset: 'general' },
    workflow: { enabled: true, defaultMode: 'off', maxRemindersPerSession: 8, firstTurns: 6, firstUsagePercent: 35, intervalTurns: 4 },
    scripts: { enabled: true, timeoutMs: 120000, allow: null },
    uiEnabled: true,
    logLevel: 'info',
    degradeOnCatalogFailure: true,
  })
  const off = registerCommands(c.ctx, {
    roles,
    workflow: wf,
    doctor,
    delegation,
    scripts,
    catalog,
    settings,
    ...(opts.readOnlyReason ? { readOnlyReason: opts.readOnlyReason } : {}),
  })
  return { c, defs, wfCalls, off }
}

test('commands: 注册 4 个命令；/pstack-mode、/pstack-roles、/pstack-status、/pstack-doctor 读写与只读降级', async () => {
  const h = makeCommandsHarness()
  assert.deepEqual([...h.defs.keys()].sort(), ['pstack-doctor', 'pstack-mode', 'pstack-roles', 'pstack-status'])
  const inv = (raw, sid = 's1') => ({ rawInput: raw, agent: { id: sid, options: { provider: 'p', model: 'm' } } })

  const modeStatus = await h.defs.get('pstack-mode').handler(inv('status'))
  assert.equal(modeStatus.kind, 'success')
  assert.ok(modeStatus.text.includes('工作流模式：on'))
  const modeOn = await h.defs.get('pstack-mode').handler(inv('on'))
  assert.equal(modeOn.kind, 'success')
  assert.deepEqual(h.wfCalls.at(-1), ['setMode', 's1', 'on'])
  const badArg = await h.defs.get('pstack-mode').handler(inv('wat'))
  assert.equal(badArg.kind, 'error')
  const noSid = await h.defs.get('pstack-mode').handler({ rawInput: 'status' })
  assert.equal(noSid.kind, 'error')

  const doctor = await h.defs.get('pstack-doctor').handler({})
  assert.equal(doctor.kind, 'success')
  assert.ok(
    doctor.text.includes('pstack doctor：ok') &&
      doctor.text.includes('✓ 宿主') &&
      doctor.text.includes('! 脚本') &&
      doctor.text.includes('提示：install sh'),
  )

  const status = await h.defs.get('pstack-status').handler(inv(''))
  assert.equal(status.kind, 'success')
  assert.ok(
    status.text.includes('会话 s1：预算=large') &&
      status.text.includes('工作流：on（2/8）') &&
      status.text.includes('子代理：活跃 1 / 最近 1') &&
      status.text.includes('decision-log:succeeded'),
  )
  const statusGlobal = await h.defs.get('pstack-status').handler({})
  assert.ok(statusGlobal.text.includes('会话 global：') && !statusGlobal.text.includes('工作流：'))

  const rolesAll = await h.defs.get('pstack-roles').handler(inv(''))
  assert.equal(rolesAll.kind, 'success')
  assert.ok(rolesAll.text.includes('feature: *p/m @medium'))
  const rolesOne = await h.defs.get('pstack-roles').handler(inv('feature'))
  assert.equal(rolesOne.kind, 'success')
  assert.ok(rolesOne.text.includes('p/m @medium'))
  const rolesMissing = await h.defs.get('pstack-roles').handler(inv('nope'))
  assert.equal(rolesMissing.kind, 'error')
  assert.ok(rolesMissing.text.includes('PSTACK_ROLE_UNKNOWN'))

  h.off()
  assert.equal(h.defs.size, 0)

  const ro = makeCommandsHarness({ readOnlyReason: () => '宿主过低只读' })
  const roStatus = await ro.defs.get('pstack-mode').handler(inv('status'))
  assert.equal(roStatus.kind, 'success')
  const roOn = await ro.defs.get('pstack-mode').handler(inv('on'))
  assert.equal(roOn.kind, 'error')
  assert.ok(roOn.text.includes('PSTACK_HOST_UNSUPPORTED') && roOn.text.includes('宿主过低只读'))
  const roCompact = await ro.defs.get('pstack-mode').handler(inv('compact'))
  assert.equal(roCompact.kind, 'error')
  ro.off()
})
