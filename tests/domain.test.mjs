import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { ROLE_DEFS, ROLE_KEYS, BUDGETS, BUDGET_OFFSET, SCRIPT_IDS, CROSS_JUDGE_KEY, MAX_PANEL_ENTRIES } from '../dist/shared/constants.js'
import { ERROR_CATALOG, PstackError, ok, fail, fromError, correlationId, formatFailure, problem } from '../dist/shared/errors.js'
import { shiftEffort, checkEffort, isEffort } from '../dist/domain/roles/budget.js'
import { findRole, resolveRole, selectCrossJudge, summarizeEffective, inferVendor } from '../dist/domain/roles/resolve.js'
import {
  createWorkflowState,
  parseWorkflowState,
  usagePercent,
  evaluateCheckpoint,
  applyReminder,
  composeReminder,
  pushRecentError,
  briefState,
} from '../dist/domain/workflow/checkpoint.js'
import {
  canTransition,
  transition,
  isActiveState,
  isTerminal,
  createRecord,
  activeCount,
  pruneRecords,
  deriveChildName,
  encodeMarker,
  decodeMarkers,
  stripMarkers,
  composePrompt,
  summarizeOutput,
} from '../dist/domain/delegation/ledger.js'
import {
  buildScriptInvocation,
  buildChildEnv,
  resolveInside,
  resolveInScratch,
  SCRIPT_DESCRIPTORS,
  isScriptId,
} from '../dist/domain/script/registry.js'

const baseCtx = (over = {}) => ({
  budget: 'large',
  catalog: {
    ok: true,
    fetchedAt: 1,
    errors: [],
    providers: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        status: 'ok',
        models: [
          { id: 'claude-a', efforts: ['low', 'medium', 'high', 'xhigh'], vendor: 'anthropic' },
          { id: 'claude-plain', efforts: [], vendor: 'anthropic' },
        ],
      },
      {
        id: 'openai',
        name: 'OpenAI',
        status: 'ok',
        models: [{ id: 'gpt-b', efforts: ['low', 'medium', 'high', 'xhigh'], vendor: 'openai' }],
      },
    ],
  },
  policy: { available: true, mode: 'unrestricted' },
  ...over,
})

test('roles: 9 canonical roles, 3 panel roles, unique ids, 3 budgets offsets', () => {
  assert.equal(ROLE_DEFS.length, 9)
  assert.equal(new Set(ROLE_KEYS).size, 9)
  assert.equal(new Set(ROLE_DEFS.map((r) => r.id)).size, 9)
  assert.equal(ROLE_DEFS.filter((r) => r.panel).length, 3)
  assert.deepEqual([...BUDGETS], ['large', 'medium', 'small'])
  assert.deepEqual(BUDGET_OFFSET, { large: 0, medium: -1, small: -2 })
  assert.equal(findRole('feature, refactoring')?.key, 'feature, refactoring')
  assert.equal(findRole('FEATURE-REFACTORING')?.id, 'feature-refactoring')
  assert.equal(findRole('arena cross-judge pool')?.key, CROSS_JUDGE_KEY)
  assert.equal(findRole('unknown-role'), null)
  assert.equal(MAX_PANEL_ENTRIES, 5)
})

test('budget: shiftEffort is monotonic & clamped; checkEffort validates support', () => {
  assert.equal(shiftEffort('medium', 'large'), 'medium')
  assert.equal(shiftEffort('medium', 'medium'), 'low')
  assert.equal(shiftEffort('low', 'small'), 'low')
  assert.equal(shiftEffort('xhigh', 'small'), 'medium')
  assert.equal(shiftEffort('high', 'small'), 'low')
  assert.deepEqual(checkEffort(undefined, 'large', ['high']).ok, true)
  assert.equal(checkEffort('xhigh', 'medium', ['high']).effort, 'high')
  assert.equal(checkEffort('xhigh', 'medium', ['low']).reason, 'UNSUPPORTED')
  assert.equal(checkEffort('high', 'large', []).reason, 'NO_EFFORT_SUPPORT')
  assert.equal(checkEffort('bad', 'large', ['high']).reason, 'INVALID_EFFORT')
  assert.equal(isEffort('xhigh'), true)
  assert.equal(isEffort('none'), false)
})

test('resolveRole: inherit default, explicit with budget shift, effort unsupported', () => {
  const inh = resolveRole('bug-fix', null, baseCtx())
  assert.equal(inh.via, 'inherit')
  assert.equal(inh.effective[0].kind, 'inherit')
  assert.equal(inh.configured, false)
  assert.equal(inh.degraded, false)

  const routed = resolveRole(
    'bug-fix',
    { entries: [{ provider: 'anthropic', model: 'claude-a', effort: 'xhigh' }] },
    baseCtx({ budget: 'medium' }),
  )
  assert.equal(routed.via, 'file')
  assert.deepEqual(routed.problems, [])
  assert.equal(routed.effective[0].kind, 'route')
  assert.equal(routed.effective[0].effort, 'high')
  assert.equal(routed.effective[0].baseEffort, 'xhigh')
  assert.equal(summarizeEffective(routed.effective[0]), 'anthropic/claude-a @high')

  const unsupported = resolveRole('bug-fix', { entries: [{ provider: 'anthropic', model: 'claude-plain', effort: 'high' }] }, baseCtx())
  assert.equal(unsupported.problems[0].code, 'PSTACK_EFFORT_UNSUPPORTED')
  assert.equal(unsupported.effective.length, 0)

  const unknown = resolveRole('bug-fix', { entries: [{ provider: 'nope', model: 'x' }] }, baseCtx())
  assert.equal(unknown.problems[0].code, 'PSTACK_ROUTE_NOT_FOUND')
  assert.ok(Array.isArray(unknown.problems[0].suggestions))
})

test('resolveRole: policy denial never falls back; catalog unavailable falls back degraded', () => {
  const denied = resolveRole(
    'bug-fix',
    { entries: [{ provider: 'anthropic', model: 'claude-a', effort: 'high' }] },
    baseCtx({
      policy: { available: true, mode: 'allowlist', allowedRoutes: [{ provider: 'openai', model: 'gpt-b', effort: 'high' }] },
    }),
  )
  assert.equal(denied.problems[0].code, 'PSTACK_MODEL_POLICY_DENIED')
  assert.equal(denied.effective.length, 0)

  const allowEffortShift = resolveRole(
    'bug-fix',
    { entries: [{ provider: 'anthropic', model: 'claude-a', effort: 'xhigh' }] },
    baseCtx({
      budget: 'medium',
      policy: { available: true, mode: 'allowlist', allowedRoutes: [{ provider: 'anthropic', model: 'claude-a', effort: 'high' }] },
    }),
  )
  assert.equal(allowEffortShift.effective[0].effort, 'high')

  const down = baseCtx({ catalog: { ok: false, fetchedAt: 0, errors: [], providers: [] } })
  const fallback = resolveRole('bug-fix', { entries: [{ provider: 'anthropic', model: 'claude-a' }] }, down)
  assert.equal(fallback.degraded, true)
  assert.equal(fallback.effective[0].kind, 'inherit')
  assert.equal(fallback.via, 'fallback')
  assert.equal(fallback.problems[0].code, 'PSTACK_CATALOG_UNAVAILABLE')

  const argsFail = resolveRole('bug-fix', null, { ...down, argsExplicit: true, argsRoute: { provider: 'anthropic', model: 'claude-a' } })
  assert.equal(argsFail.degraded, false)
  assert.equal(argsFail.problems[0].code, 'PSTACK_CATALOG_UNAVAILABLE')
  assert.equal(argsFail.effective.length, 0)
})

test('resolveRole: panel roles keep all entries; single roles warn on >1; cross-judge picks other vendor', () => {
  const panel = resolveRole(
    'swarm workers',
    {
      entries: [
        { provider: 'anthropic', model: 'claude-a' },
        { provider: 'openai', model: 'gpt-b' },
      ],
    },
    baseCtx(),
  )
  assert.equal(panel.problems[0].code, 'PSTACK_CFG_INVALID')
  assert.equal(panel.effective.length, 1)

  const runners = resolveRole(
    'arena runners',
    {
      entries: [
        { provider: 'anthropic', model: 'claude-a' },
        { provider: 'openai', model: 'gpt-b' },
      ],
    },
    baseCtx(),
  )
  assert.equal(runners.effective.length, 2)
  assert.deepEqual(runners.problems, [])

  const judgeSame = resolveRole(
    CROSS_JUDGE_KEY,
    {
      entries: [
        { provider: 'anthropic', model: 'claude-a' },
        { provider: 'openai', model: 'gpt-b' },
      ],
    },
    baseCtx({ parent: { provider: 'anthropic', model: 'claude-a', vendor: 'anthropic' } }),
  )
  assert.equal(judgeSame.effective.length, 1)
  assert.equal(judgeSame.effective[0].provider, 'openai')
  assert.equal(judgeSame.degraded, false)

  const judgeNone = selectCrossJudge(
    [{ kind: 'route', provider: 'anthropic', model: 'claude-a', vendor: 'anthropic' }, { kind: 'inherit' }],
    'anthropic',
  )
  assert.equal(judgeNone.judge, null)
  assert.equal(judgeNone.degraded, true)
  assert.equal(judgeNone.reason, 'NO_OTHER_VENDOR')
  assert.equal(selectCrossJudge([{ kind: 'route', provider: 'x', model: 'y' }], 'anthropic').judge, null)

  assert.equal(inferVendor('anthropic', 'claude-a'), 'anthropic')
  assert.equal(inferVendor('openai', 'gpt-b'), 'openai')
})

test('workflow checkpoint: thresholds, interval, max, compact, turn-level once, parse guard', () => {
  assert.equal(usagePercent(0, 100), undefined)
  assert.equal(usagePercent(50, 100), 50)
  assert.equal(usagePercent(200, 100), 100)

  const cfg = { firstTurns: 6, firstUsagePercent: 35, intervalTurns: 4 }
  const ev = (over) => evaluateCheckpoint({ mode: 'on', turn: 1, step: 0, remindersUsed: 0, maxReminders: 8, config: cfg, ...over })
  assert.equal(ev({ mode: 'off' }).shouldInject, false)
  assert.equal(ev({ turn: 5 }).shouldInject, false)
  assert.equal(ev({ turn: 6 }).trigger, 'first-turn-threshold')
  assert.equal(ev({ turn: 2, contextUsagePercent: 35 }).trigger, 'first-context-threshold')
  assert.equal(ev({ remindersUsed: 8 }).reason.includes('max'), true)
  assert.equal(ev({ remindersUsed: 1, turn: 10, lastReminderTurn: 10 }).reason, 'already injected this turn')
  assert.equal(ev({ remindersUsed: 1, turn: 10, lastReminderTurn: 7 }).shouldInject, false)
  assert.equal(ev({ remindersUsed: 1, turn: 10, lastReminderTurn: 6 }).trigger, 'interval-turn')
  assert.equal(ev({ remindersUsed: 2, compactPending: true, turn: 3 }).trigger, 'compact')
  assert.equal(ev({ force: 'compact' }).trigger, 'compact')

  let s = createWorkflowState('sess_1', 100, 'off')
  assert.equal(parseWorkflowState(s, 'sess_1')?.mode, 'off')
  assert.equal(parseWorkflowState({ ...s, schemaVersion: 2 }, 'sess_1'), null)
  assert.equal(parseWorkflowState({ ...s, sessionId: 'other' }, 'sess_1'), null)
  assert.equal(parseWorkflowState({ ...s, mode: 'evil' }, 'sess_1'), null)
  s = applyReminder({ ...s, mode: 'on', compactPending: true }, 'compact', 3, 1, 200)
  assert.equal(s.remindersUsed, 1)
  assert.equal(s.lastReminderTurn, 3)
  assert.equal(s.startedAtTurn, 3)
  assert.equal(s.compactPending, undefined)
  s = pushRecentError(s, { at: 1, code: 'PSTACK_X', correlationId: 'abc' })
  assert.equal(s.recentErrors.length, 1)
  const text = composeReminder(s, 'interval-turn', 'r')
  assert.ok(text.length <= 1200 && text.includes('interval-turn'))
  const brief = briefState(s)
  assert.equal(brief.recentErrors, 1)
  assert.equal(brief.compactPending, false)
  assert.equal(parseWorkflowState(JSON.parse(JSON.stringify(s)), 'sess_1')?.remindersUsed, 1)
})

test('delegation ledger: transitions, prune keeps active, markers/prompt/summarize', () => {
  assert.equal(canTransition('creating', 'running'), true)
  assert.equal(canTransition('done', 'failed'), false)
  assert.equal(transition('cancelling', 'done'), 'done')
  assert.equal(transition('cancelling', 'creating'), 'cancelling')
  assert.equal(isTerminal('cancelled'), true)
  assert.equal(isActiveState('creating'), true)

  const ts = 1_000_000
  const rec = (rid, state, endedAt) => ({
    rid,
    parentSessionId: 'p',
    name: rid,
    role: 'bug-fix',
    state,
    startedAt: ts,
    ...(endedAt ? { endedAt } : {}),
  })
  const routes = { kind: 'route', provider: 'anthropic', model: 'claude-a', effort: 'high' }
  const created = createRecord({ rid: 'r1', parentSessionId: 'p', name: 'n', role: 'bug-fix', route: routes, now: ts, correlationId: 'c' })
  assert.equal(created.state, 'creating')
  assert.equal(created.provider, 'anthropic')
  assert.equal(created.effort, 'high')
  const records = [created, rec('r2', 'done', ts), rec('r3', 'failed', ts - 1000)]
  assert.equal(activeCount(records), 1)
  const pruned = pruneRecords(records, ts + 1000, 1500)
  assert.deepEqual(pruned.map((r) => r.rid).sort(), ['r1', 'r2'])
  const maxed = pruneRecords([...records, rec('r4', 'done', ts + 500)], ts + 600, 999999, 2)
  assert.ok(maxed.length <= 2 && maxed.some((r) => r.rid === 'r1'))

  assert.equal(deriveChildName('bug-fix', 'fix it', []).startsWith('psp-bug-fix-'), true)
  const n1 = deriveChildName('bug-fix', 'fix it', [])
  assert.notEqual(deriveChildName('bug-fix', 'fix it', [n1]), n1)

  const marker = encodeMarker({ v: 1, sid: 'sess_1', rid: 'r_1', role: 'bug-fix', pi: 0, eff: [routes] })
  assert.deepEqual(decodeMarkers(`pre ${marker} post`)[0].rid, 'r_1')
  assert.equal(stripMarkers(`pre ${marker} post`).replace(/\s+/g, ' '), 'pre post')
  assert.throws(() => encodeMarker({ v: 1, sid: '../x', rid: 'r', role: 'x' }))
  assert.equal(composePrompt('bug-fix', `hello\n${marker}`, 1), '[pstack-plus role: bug-fix #2]\n\nhello')
  assert.equal(summarizeOutput({ text: 'a\n b' }, 2), 'a …')
  assert.equal(summarizeOutput([{ text: 'x' }, { text: 'y' }]), 'x y')
  assert.equal(summarizeOutput(undefined), undefined)
})

test('errors: catalog integrity, Result helpers, correlationId, formatFailure', () => {
  const keys = Object.keys(ERROR_CATALOG)
  assert.equal(keys.length, 42)
  for (const [k, v] of Object.entries(ERROR_CATALOG)) {
    assert.equal(k.startsWith('PSTACK_'), true, k)
    assert.equal(typeof v.retryable, 'boolean', k)
    assert.ok(v.zh.length > 0 && v.hint.length > 0, k)
  }
  assert.equal(ERROR_CATALOG.PSTACK_DELEGATE_FAILED.retryable, true)
  const o = ok(42)
  assert.equal(o.ok, true)
  const f = fail('PSTACK_ARG_INVALID', undefined, 'bad')
  assert.equal(f.ok, false)
  const mapped = fromError(new PstackError('PSTACK_SCRIPT_TIMEOUT', 'slow'))
  assert.equal(mapped.ok, false)
  const mapped2 = fromError(new Error('boom'))
  assert.equal(mapped2.code, 'PSTACK_INTERNAL')
  const cid = correlationId()
  assert.match(cid, /^[0-9a-z]{6,12}$/)
  const txt = formatFailure({ code: 'PSTACK_ARG_INVALID', message: 'm', hint: 'h', correlationId: 'c1', retryable: false })
  assert.ok(txt.includes('PSTACK_ARG_INVALID') && txt.includes('c1'))
  assert.equal(problem('PSTACK_INTERNAL').code, 'PSTACK_INTERNAL')
})

test('script registry: allow-list args, argv injection safety, path containment', () => {
  assert.equal(isScriptId('watch-pr'), true)
  assert.equal(isScriptId('rm-rf'), false)
  assert.equal(SCRIPT_IDS.length, 5)
  const ctx = {
    nodeBin: 'node',
    pluginRoot: '/plugin',
    cwd: '/ws/project',
    scratchDir: '/data/scratch/s1',
    shBin: '/bin/sh',
    jobId: 's_abc',
  }
  const bad = buildScriptInvocation('watch-pr', { pr: 1, '--evil': 'x' }, ctx)
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'PSTACK_SCRIPT_ARG_INVALID')
  const wp = buildScriptInvocation('watch-pr', { pr: 12, owner: 'acme', repo: 'demo', pretty: true, status_only: true }, ctx)
  assert.equal(wp.ok, true)
  assert.equal(wp.value.cmd, 'node')
  assert.ok(wp.value.argv.includes('/plugin/skills/dist/skills/poteto-mode/scripts/watch-pr/cli.ts'))
  assert.ok(wp.value.argv.includes('--owner') && wp.value.argv.includes('acme') && wp.value.argv.includes('--status-only'))
  assert.equal(buildScriptInvocation('watch-pr', { owner: 'a;rm' }, ctx).ok, false)
  assert.equal(buildScriptInvocation('watch-pr', { interval_sec: 2 }, ctx).ok, false)

  assert.equal(
    buildScriptInvocation('decision-log', { file: '../x.tsv', phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' }, ctx).ok,
    false,
  )
  assert.equal(buildScriptInvocation('decision-log', { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' }, ctx).ok, true)
  const dl = buildScriptInvocation('decision-log', { phase: 'a', decision: 'b', why: 'c', evidence: 'd', result: 'e' }, ctx)
  assert.equal(dl.value.envExtra.PSTACK_SCRATCH_DIR, '/data/scratch/s1')

  const tla = buildScriptInvocation('statechart-tla', { spec: 'model.tla', config: 'model.cfg' }, ctx)
  assert.equal(tla.ok, true)
  assert.ok(tla.value.argv.includes('/ws/project/model.tla'))
  assert.ok(tla.value.argv.includes('/data/scratch/s1/statechart-s_abc'))
  assert.equal(buildScriptInvocation('statechart-tla', { spec: '../../etc/passwd.tla' }, ctx).ok, false)
  assert.equal(buildScriptInvocation('statechart-tla', { spec: 'C:\\x\\a.tla' }, ctx).ok, false)
  assert.equal(buildScriptInvocation('statechart-tla', { spec: 'ok.tla', view: 'view.exe' }, ctx).ok, false)
  assert.equal(buildScriptInvocation('statechart-lean', { file: 'P.lean', theorem: 'thm_1' }, ctx).ok, true)
  assert.equal(buildScriptInvocation('statechart-lean', { file: 'P.lean', theorem: 'bad theorem' }, ctx).ok, false)
  const shMissing = buildScriptInvocation('worktree-audit', {}, { ...ctx, shBin: undefined })
  assert.equal(shMissing.code, 'PSTACK_SCRIPT_RUNTIME_MISSING')
  assert.equal(buildScriptInvocation('worktree-audit', { path: '..' }, ctx).ok, false)
  assert.equal(buildScriptInvocation('watch-pr', null, ctx).ok, false)

  assert.equal(resolveInside('/ws', 'a/b.tla', 'spec').ok, true)
  assert.equal(resolveInside('/ws', '/etc/passwd', 'spec').ok, false)
  assert.equal(resolveInScratch('/data/s1', '.hidden').ok, false)
  assert.equal(resolveInScratch('/data/s1', 'ok.tsv').ok, true)
  assert.equal(SCRIPT_DESCRIPTORS['decision-log'].risk, 'writes-scratch')

  const env = buildChildEnv(
    { PATH: '/usr/bin', GH_TOKEN: 'ghp_secret', AWS_SECRET_ACCESS_KEY: 'x', HOME: '/home/u' },
    { PSTACK_SCRATCH_DIR: '/s' },
  )
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.PSTACK_SCRATCH_DIR, '/s')
  assert.equal('AWS_SECRET_ACCESS_KEY' in env, false)
  assert.equal(
    Object.keys(env).some((k) => k.toUpperCase() === 'AWS_SECRET_ACCESS_KEY'),
    false,
  )
})
