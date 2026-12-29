# Changelog

All notable changes to `dsh-pstack-plus` are documented here. Format follows Keep a Changelog; versioning follows SemVer.

## [0.3.0] — 2026-12-29

### Added
- **FR-MODE-04 native tool restriction (`workflow.restrictNativeTools`, default `true`)**: `ToolRestrictionController` listens to `agent/created` / `agent/disposed` and workflow mode changes, applying `agent.ctx.tools.restrict({ deny: ['subagent', 'subagent_fork'] })` in the agent scope before the first tool snapshot. Missing scoped `restrict` or runtime errors are recorded as `unsupported` / `failed` and reported through `summary.workflow.toolRestriction` and the new doctor check `workflow.toolRestriction` (never claimed as restricted). Host capability probe adds `toolsRestrict` (13 capability booleans). Restriction disposers are exact and released on mode off, agent disposal, and plugin unload.
- **Native client slots for FR-UI-01 / FR-UI-03**: registers `settings.section` (`id: pstack-plus`, `order: 80`, reuses the four-tab panel with an owner-provided close button) and `conversation.input.left` (`id: pstack-mode`): `ModeToggle` reads/switches `/api/pstack-plus/workflow` + `/mode` per `sessionId` with loading/busy/disabled states, `aria-pressed`/`aria-busy`/`role=alert`, and AbortController cleanup on unmount. Host-native `/` skill menu and `/name` invocation replace the separate SkillPicker.
- **Workflow store split**: new `src/app/workflow-store.ts` (in-memory cache, serialized per-session queue, atomic sidecar writes, corrupt quarantine, coalesced async persistence) keeps `workflow-service.ts` under the 300-line warning threshold; new `src/client/ModeToggle.tsx`.

### Changed
- **Same-step workflow checkpoints**: `systemPrompt.context` now synchronously computes the current turn/usage from `context.session` (`readSessionTimeline`) and calls `WorkflowService.contextForStep`, so reminders are assembled into the current step instead of lagging one step or leaking into the next turn. `agent/created` preloads session state; `agent/pre-step` remains as a fallback. Compaction may re-inject within the same turn after `compactOn` invalidates the old runtime-context snapshot.
- **Mode change wiring**: `WorkflowService.onModeChange` notifies host-side listeners after `setMode` (even when persistence fails, because the in-memory mode is already effective); `setMode` accepts sources `ui` / `command` / `tool`.
- Client i18n expanded to 69 keys per locale (zh/en) for the settings section and mode chip; CSS adds self-contained theme-fallback styles for standalone slots (dark mode + reduced motion).
- Version and docs bumped to `0.3.0`: FR-MODE-03/04, FR-UI-01/03, docs 11/12/14/16/17/18/19/20/22, README, docs index — explicit remaining gaps (`storageDomain`, prompt-level presets, Typert Remote, L6/L7 runs).

### Fixed
- **Workflow state race**: `WorkflowStore.persist` only updates the cache if the session entry was not replaced while the async write was in flight; same-millisecond timestamps no longer let an old snapshot overwrite a newer synchronous checkpoint state. `schedulePersist` writes the latest in-memory state and coalesces per session.
- **Compaction checkpoint bug**: `evaluateCheckpoint` now checks force/compact before the "already injected this turn" guard, allowing post-compaction re-injection in the same turn within the reminder budget.
- **Host smoke assertions** extended for `toolsRestrict`, `summary.workflow.toolRestriction`, doctor `workflow.toolRestriction`, and the four client slot strings in the served bundle.

### Verification
- `npm run verify` passes: `check-boundaries` 100 files 0 errors / 0 warnings; `check-install` manifest 0.3.0; `drift-check` OK; `check-docs` 30 docs 0 errors / 0 warnings; client bundle 57,513 bytes (code 38,409 + CSS 17,720); i18n zh=69 / en=69 (used=54); `node --test tests/*.test.mjs` 69/69 (new `tests/workflow-native.test.mjs` covers restriction lifecycle/fail-soft/sync checkpoints/compaction re-injection/persistence, `tests/client-slots.test.mjs` executes the built bundle to assert 4 slot registrations and 8 disposer cleanups).
- `node scripts/host-probe.mjs --strict` and isolated `npm run host:smoke` pass on DSH `0.3.0-rc.5` (real HTTP API + login + served bundle with new slot strings + log assertions); L6 real-model e2e and L7 performance baseline remain not executed.

## [0.2.0] — 2026-12-28

### Added
- **Native host integration (DSH 0.3.0-rc.5+, no upper version cap)**: Cordis plugin entry with capability probing, per-surface fail-soft degradation, effect-based lifecycle, unified observability (`$DSH_HOME/pstack-plus/`), and hot-updatable client bundle.
- **7 tools**: `pstack_setup`, `pstack_roles`, `pstack_models`, `pstack_subagent`, `pstack_interrupt`, `pstack_script`, `pstack_status`.
- **4 slash commands**: `/pstack-mode`, `/pstack-doctor`, `/pstack-status`, `/pstack-roles`.
- **9 canonical roles** with explicit / `auto` / `inherit-parent` entries, ordered fallback, budget offsets (`large 0 / medium -1 / small -2`), effort ladder (`low < medium < high < xhigh`), and host policy intersection.
- **Role model store**: atomic writes, lock, CAS revision, 3-generation backups, quarantine of corrupt files, v1/v2 migration, `models.json` backup/repair.
- **Delegation orchestration**: concurrency/depth admission, timeout & cancellation, ledger with no orphan records, ancestor-only interrupt, prompt-prefix persona presets (`general`, `poteto-agent`, `comment-sicko`, `pstack-readonly`).
- **Workflow mode**: sidecar checkpoint engine, `/pstack-mode on|off|compact`, runtime-context injection via host `systemPrompt.context`, compaction recovery via `session/event`.
- **Whitelisted script runner**: `run-skill`, `decision-log`, `statechart`, `watch-pr`, `worktree-audit`; argv-only spawn, env allow-list, cwd/input realpath containment, timeout/cancel with process-tree kill, 256 KiB output cap, scratch pruning.
- **Skills provider**: 60 compiled upstream skills (22 playbooks, 2 agents), drift-checked manifest, model-invocable filtering.
- **Local HTTP API & panel**: `/api/pstack-plus/*` on loopback with Host/Origin/Same-Origin checks, `x-pstack-api: 1` mutation header, 64 KiB body cap, token-bucket rate limit, security headers; React 4-tab panel (Overview / Roles / Skills / Doctor) with zh/en i18n, responsive adaptive styling and reduced-motion support.
- **Doctor & metrics**: capability probe, config/catalog/skills/scripts checks, repair & cleanup, counters, recent errors, structured redacted logs.
- **Engineering gates**: ADR-007 boundary/layering/cycle gate with self-test, docs consistency gate, drift check, client bundle verification, offline test suite and real-host smoke script.

### Fixed
- **Electron `app.asar` version detection**: `src/host/compat/probe.ts` now falls back to the Electron virtual path `readFileSync(<asar>/package.json)` when raw ASAR parsing fails, so the real desktop host reports `host.version=0.3.0-rc.5` instead of `unknown`.
- **Real-host data consistency**: `hostInfo.presetsRegistered` is now a dynamic getter reflecting `probe.presetsRegistered` after `ready` (4 entries incl. `poteto-mode`, matching `/doctor`).
- **Overview host capabilities**: `hostInfo.capabilities` is exposed as a dynamic getter and included in the API host type; the Overview tab now renders real capability badges instead of `—`.

### Changed
- **Module boundaries & line hygiene**: split `src/domain/script/descriptors.ts`, `src/app/script-guards.ts`, `src/app/role-store-helpers.ts`, `src/app/delegation-types.ts`; deleted dead `src/host/ctx-utils.ts`; split oversized tests into focused suites and wrapped long lines. `scripts/check-boundaries.mjs` now reports 0 errors / 0 warnings (95 files).
- **Real-host tooling**: added `scripts/host-cli.mjs` (zero-dependency DSH CLI/Desktop locator + ASAR floor parser), `scripts/host-probe.mjs` (JSON/human probe with `--strict`), and `scripts/host-smoke.mjs` (isolated temp `DSH_HOME`, install, launch, API/UI/log/auth/cookie/bundle assertions, cleanup).

### Verification
- `npm run verify`: build + static gates + client bundle check (50,988 bytes) + i18n (zh=60/en=60) + 63 offline tests all pass.
- `node scripts/host-probe.mjs --strict`: detects DSH `0.3.0-rc.5` (Desktop/Electron) — compatible.
- `npm run host:smoke`: PASS on isolated real DSH `0.3.0-rc.5` (7 tools, 60 skills, 12 capabilities, `poteto-mode` preset, doctor/skills/roles/catalog/settings APIs, cross-origin 403, 303 login + cookie + composed client bundle 200, expected log events, no `bootstrap_failed`).

### Security
- No outbound plugin network; no secret/token storage or logging; log/error redaction; strict path containment; React text-only rendering (no `innerHTML`/`eval`).