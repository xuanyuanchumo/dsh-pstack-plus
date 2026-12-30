---
title: ADR-011 L7 性能基线与 L6 真实模型 E2E 门禁
doc_id: adr-011
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - scripts/perf-metrics.mjs
  - scripts/lib/perf-runtime.mjs
  - scripts/ui-perf.mjs
  - scripts/e2e-live.mjs
  - tests/baselines/perf.json
  - tests/baselines/ui-perf.json
derived_from:
  - arch-overview
  - design-perf-obs
  - test-plan
---

# ADR-011：L7 性能基线与 L6 真实模型 E2E 门禁

- 状态：已采纳（v0.5.0 落地）
- 日期：2026-12-29
- 相关：ADR-007、ADR-008、18 性能预算与日志观测、20 测试策略与验收门禁

## 1. 背景

0.4.0 仅有 bundle 体积基线；NFR-PERF-01..05 的计时/内存/空闲 CPU/渲染指标没有自动基线，L6 真实模型端到端工具调用没有门控脚本。需要在不拖慢常规 `verify`、不泄露凭据、不污染用户 profile 的前提下建立可复现门禁。

## 2. 决策

### 2.1 L7 运行时基线（`scripts/perf-metrics.mjs` + `scripts/lib/perf-runtime.mjs`）

- 进程内夹具（`scripts/lib/perf-fixture.mjs`）：伪 apply ctx 统计 listener/effect 泄漏；真实 `HostProbe`；真实 app 服务运行时（20 providers × 5 models 假目录、60 技能搜索夹具容错填默认字段）；`DelegationService` 预检假端口。
- `PERF_BUDGETS` 绝对预算：`applyP95Ms ≤50`、`capabilityProbeP95Ms ≤5`、`rolesP95Ms ≤20`、`statusP95Ms ≤50`、`modelsP95Ms ≤800`、`subagentPrecheckP95Ms ≤100`、`skillCatalogViewMs ≤10`、`skillSearchMsPer60 ≤4`、`memoryDeltaMbAfter50Loops ≤15`、`idleCpuPercent <1`、`mountUnmountLeakCount =0`、`disposeP95Ms ≤500`。
- 计时项以 `tests/baselines/perf.json` 为基线做 **1.5× 回归上限**，并叠加 **2ms 绝对噪声垫**（上限取 `max(base×1.5, base+2ms)`，避免亚毫秒/低毫秒计时抖动造成 CI 误报；大数值回归仍由 1.5× 与绝对预算双重拦截）；每项计时独立采样两次取较低值、泄漏与内存增量取较高值，过滤瞬时系统负载/GC 抖动，真实回归仍会在两次采样中持续出现；绝对值门禁始终生效。支持 `--update`、`--json`、`--idle-ms`（默认 2000ms）。
- 命令：`npm run perf:runtime`（`node --expose-gc`）、`npm run perf:update`（重写 runtime + UI + bundle 基线）、`verify:perf` 串联三项门禁。

### 2.2 L7 UI 渲染基线（`tests/ui-perf.test.tsx` + `scripts/ui-perf.mjs`）

- jsdom 中 mock API，`OverviewTab` 渲染 12 次取 10 个 warm 样本 p95；绝对预算 `120ms`；基线 `tests/baselines/ui-perf.json`（本轮更新后 `overviewFirstRenderP95Ms=7.5`）。
- 回归上限 `max(base*2.5, base+20)`；`PSTACK_UI_PERF_UPDATE=1` 写基线、`PSTACK_UI_PERF_GATE=1`（由 `scripts/ui-perf.mjs` 显式门禁运行）启用回归判定。

### 2.3 L6 真实模型 E2E（`scripts/e2e-live.mjs`，`npm run host:e2e`）

- 默认 **安全 SKIP**：只有显式 `PSTACK_E2E_LIVE=1` 或 `--live` 才执行；需要真实模型凭据（`DEEPSEEK_API_KEY` / `DSH_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`），缺失时返回 `skipped` 与 `credentialEnv: []`。
- 执行步骤：隔离 `DSH_HOME` → `--from-default-profile headless` 建 profile → `plugin add file:<root>` → `headless --json` 任务（强制调用 `pstack_status` 后回复 `PONG`）→ 断言 exit_zero、日志 `plugin.activated`、`tools.registered count:7`、无 `bootstrap_failed`、回复含 PONG 与实际工具调用。
- Windows 使用 cmd 启动；超时 `taskkill`；失败保留临时目录；输出脱敏 token；不读取/不打印真实 profile 凭据。

## 3. 后果

- 正面：`verify:perf` 同时守 bundle 体积、运行时/内存/泄漏/空闲 CPU 与 UI 首屏渲染；每次发布必须显式记录 L6 是否执行及跳过原因（诚实标注 SKIP）。
- 约束/已知限制：本机无模型 provider key，本轮 L6 实际执行结果为 SKIP（`ok:true, skipped:true, reason:'未设置 PSTACK_E2E_LIVE=1...'`），取得凭据后以 `PSTACK_E2E_LIVE=1 npm run host:e2e` 验证真实模型调用；性能基线对机器负载敏感，升级依赖或大改后需 `perf:update` 并审阅差异。
