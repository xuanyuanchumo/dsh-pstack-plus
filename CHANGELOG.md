# Changelog

All notable changes to `dsh-pstack-plus` are documented here. Format follows Keep a Changelog; versioning follows SemVer.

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