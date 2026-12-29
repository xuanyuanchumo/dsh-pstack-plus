# Changelog

All notable changes to `dsh-pstack-plus` are documented here. Format follows Keep a Changelog; versioning follows SemVer.

## [0.4.0] — 2026-12-29

### Added
- **Unified TS/React/Vite/Vitest/Vite+ toolchain (ADR-008)**: added root `vite.config.ts` (`defineConfig` from `vite-plus`) with Vite 8/Rolldown library build (`src/client/index.tsx`, CJS, `react` external, `@vitejs/plugin-react` classic runtime), Vitest config, type-aware Vite+ lint/check config (`typeAware: true`, `typeCheck: true`), fmt settings and run tasks. `scripts/lib/vite-dsh-client.mjs` wraps the Vite chunk and extracted CSS asset into the unchanged `window.__ModuleLoader__.load({ id, factory, meta.stylesheets })` contract, strips Vite's internal `/*$vite$:N*/` CSS marker, and emits a single deterministic `dist/client.js`. `vp build` and `node scripts/build-client.mjs --check` produce byte-identical output.
- **Vitest test suite + React component coverage**: migrated all tests from `node:test` to `vite-plus/test` (Vitest 5.1.2); added `tests/client-component.test.tsx` (jsdom + `@testing-library/react`) covering `ModeToggle` (no-session, load/toggle POST contract + `x-pstack-api`/same-origin header + `aria-pressed`, `available=false`, error `role=alert`, unmount `AbortController`, session-switch stale-response race) and `SettingsSection`/`PanelApp` (close callback, 4 tabs, panel id, no close button without owner). Total: 18 files / 78 tests.
- **Deterministic bundle baseline gate (`verify:perf`)**: `scripts/perf-baseline.mjs` computes raw/gzip(level 9)/code/CSS bytes from `dist/client.js`, stores `tests/baselines/bundle-size.json` (`{ totalBytes: 55,519; gzipBytes: 15,596; codeBytes: 36,406; cssBytes: 17,720 }`), enforces gzip ≤120 KB / CSS ≤25 KB and ≤15% regression over baseline; `perf:update` refreshes the baseline; `tests/perf-baseline.test.mjs` covers parsing and budget evaluation.
- **New ADR and 0.4.0 documentation baseline**: `docs/06-决策/ADR-008-前端构建与测试工具链-Vite-Vitest-VitePlus.md`, manifest entry (`adr-008-toolchain`), docs 31 篇, version 0.4.0 across `package.json`/`dsh-plugin.json`/`src/shared/constants.ts`/manifest/frontmatter/README/CHANGELOG.

### Changed
- `package.json` scripts: `build:client` now runs `vp build`; `test` runs `vp test run`; added `test:watch`, `verify:lint` (`vp check --deny-warnings`), `perf:check`, `perf:update`, `verify:perf`; `verify` order is build → static → client (deterministic check + `tsc -p tsconfig.client.json`) → perf → i18n → lint → test. Replaced direct `esbuild` devDependency with `vite-plus` 1.12.0 + `vitest` 5.1.2 + `@vitejs/plugin-react` 6.4.0 + dev-only `react`/`react-dom`/`@types/react-dom`/`jsdom`/`@testing-library/react`/`@testing-library/dom`.
- `src/client/index.tsx` imports `./styles.css` so Vite owns CSS extraction (`cssCodeSplit: false`, `cssMinify: false`, `emptyOutDir: false` to preserve `dist/host`); `src/client/env.d.ts` declares CSS modules; `createClient()` no longer takes an unused React parameter while the wrapper still validates injected `require('react')` and returns `createClient()`; `createUiKit` validates the injected React runtime.
- `scripts/check-boundaries.mjs` now scans `vite.config.ts` as well (106 files 0/0); `scripts/build-client.mjs` uses Vite's programmatic `build()` via `vite-plus` and reports code/CSS bytes from the bundle header.
- Hardened input validation and removed implicit `String(unknown)` coercions: `api-handler` `/roles/reset` and `/mode`; `pstack_roles` `action`/`role`; `script-guards` path args now require strings; `settings.ts` warnings describe invalid values by type for objects; `config/schema.ts` `updatedBy` requires string enum; `delegate-tools` safe preset display; `paths` use `startsWith`; `util.mapLimit` avoids sparse `new Array`; `script/registry.ts` removes self-assignment; unused imports/functions removed across tests/scripts.

### Fixed
- Vite CSS asset carries an internal `/*$vite$:N*/` marker that would otherwise leak into host `meta.stylesheets`; stripped during wrapper generation (CSS 17,720 bytes exact).
- `npm run host:smoke` assertions remain green against the new Vite bundle (4 client slot strings, `toolsRestrict`, `workflow.toolRestriction`, doctor checks, 403 origin guard, 7 tools, 60 skills, 13 capabilities).
- `docs/04-架构与设计/12-详细设计-DSH适配与兼容性层.md` stale 12-capability/C-13 text completed earlier is aligned with 13 capabilities and 4 real slots.

### Verification
- `npm run verify` passes: `check-boundaries` 106 files 0 errors / 0 warnings; `check-install` manifest 0.4.0; `drift-check` OK; `check-docs` 31 docs 0/0; `verify:client` `dist/client.js` up to date (55,519 bytes, code 36,406, css 17,720, v0.4.0) + `tsc -p tsconfig.client.json`; `verify:perf` OK (gzip 15,596 ≤ 122,880; css 17,720 ≤ 25,600); `verify:i18n` zh=69/en=69 (used=54); `verify:lint` `vp check --deny-warnings` 0 warnings/errors/type errors in 102 files; `vp test run` 18 files / 78 tests passed.
- `node scripts/host-probe.mjs --strict`: DSH `0.3.0-rc.5` compatible (floor only, no upper bound). `npm run host:smoke`: PASS (11,160 ms) on isolated `DSH_HOME` — summary v0.4.0, host 0.3.0-rc.5, 13 capabilities, 60 skills, 9 roles, 7 tools, doctor `workflow.toolRestriction`, 403 origin guard, login 303 + cookie, Vite client bundle with 4 slots, no bootstrap failure.
- `vp build` and `node scripts/build-client.mjs --check` output SHA-256 identical (`4F4D35414ED38F23F737433FF5035FCF8F45675167CF8EE808B4118BBE48C061`).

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