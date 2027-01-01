# Changelog

All notable changes to `dsh-pstack-plus` are documented here. Format follows Keep a Changelog; versioning follows SemVer.

## [0.11.0] — 2027-01-01（已发布）

### Added
- **ADR-017 第二轮审计：异步收敛与代际隔离加固**：`docs/06-决策/ADR-017-第二轮审计异步收敛与代际隔离加固.md`。
- **回归测试**：新增 `tests/hardening-ops.test.mjs` 6 项（脚本取消无 `close` 兜底与预中止顺序、metrics 写盘失败重试、ModelCatalog 失效后迟到响应不污染缓存、storageDomain 旧代际 detach 不误关新句柄、Doctor 部分写失败清理临时文件、`ScriptService.dispose()` 幂等且关闭后拒绝新任务）；`tests/client-remote.test.tsx` 追加 1 项（重叠安装释放旧安装不误清新 invoker、无 `slots` 的 `createClient().apply` 清理释放 Remote）。
- **脚本任务纯函数拆分**：`src/app/script-job-summary.ts`（`summarizeJobFailure`），保持 `script-service.ts` 388 行 <400 硬上限，沿职责边界拆分。
- **宿主 0.4.0-rc.2 实证回写**：README、01/02 宿主研究、12/14 架构设计、20/21/22 验证交付文档同步当前真机基线（`spawn` provider 支持 preset 但宿主注册表为空 → `prompt-fallback`、storageDomain 健康、16 项能力快照）。

### Changed
- **版本同步 0.11.0**：`package.json`、`package-lock.json`、`dsh-plugin.json`、`src/shared/constants.ts`、`docs/doc-manifest.json` 与全部文档 frontmatter；测试基线 `tests/host-adapters.test.mjs`、`tests/ui-perf.test.tsx` fixture 同步。
- **性能基线刷新（0.11.0）**：bundle **84,841 bytes**（code 60,903 + CSS 21,743，gzip 24,259）；runtime `applyP95Ms=4.01`、`disposeP95Ms=5.085`、`capabilityProbeP95Ms=0.007`、`rolesP95Ms=0.319`、`statusP95Ms=0.463`、`modelsP95Ms=0.23`、`skillCatalogViewMs=0.046`、`skillSearchMsPer60=0.0266`、`memoryDeltaMbAfter50Loops=0.057`、`subagentPrecheckP95Ms=0.079`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=7.97`（预算 120ms）。

### Fixed
- **脚本卸载窗口孤儿任务**：`ScriptService.dispose()` 先置 `disposed` 位（幂等），`run()` 入口直接返回 `PSTACK_SCRIPT_DISABLED`，不会在关闭/卸载窗口又拉起新子进程。
- **脚本取消可能被误判/永久挂起**：`ScriptJobRunner.start()` 先布超时再挂 abort 监听；`cancel()` 清除超时并调度取消宽限兜底（`SCRIPT_KILL_GRACE_MS + 3000`），无 `close` 事件的句柄按 `cancelled` 收敛且保留已脱敏摘要/`truncated`，不再被后续超时覆盖为 `timed_out`；`timedOut`/`cancelled` 互斥且幂等。
- **storageDomain 代际误关**：`WorkflowStore.detachDomain(expected?)` 仅当 `expected` 缺省或等于当前句柄时关闭并置空，host 每个注入代际独立持有 `ownHandle`/`cancelled`，移除 host 侧额外的 `previous.close()`；旧代际清理不再误关新 attach 的域句柄，关闭恰好一次。
- **ModelCatalog 迟到响应污染缓存**：`invalidate()` 同时清 `inflight` 并递增 `snapshotSeq`/`policySeq`；`snapshot()`/`resolvePolicy()` 仅最新序号可回填缓存，旧响应只返回原调用方；`policyCache` 过期时间按完成时刻计算。
- **metrics 写盘失败不重试**：`ObservabilityService.persistMetrics()` 在 `writeTextAtomic` 抛错时恢复 `dirty=true`，下一次 `flush`/事件可重试。
- **Doctor 临时文件残留**：`storageDirCheck` 在 `finally` 无条件移除 `.doctor-*.tmp`，覆盖写入部分成功后抛错路径。
- **客户端 Remote 注销与清理泄漏**：`api.ts` 新增 `clearRemoteInvoker(invoker)` 仅按引用匹配清空；`remote-transport` 清理按实例引用注销；`createClient().apply` 先构建幂等 `cleanup`（无 `slots` 时同样释放已安装 Remote），`registerWith` 对 `disposed` 后的迟到注册/注入 disposer 立即释放。

### Verification
- `npm run verify` 全绿：`check-boundaries` 149 文件 0 error / 17 条 >300 行预警（均 ≤400 硬上限）；`check-install` manifest 0.11.0 0 warning；`drift:check` clean；`check-docs` 40 篇 0/0；bundle 84,841 bytes（code 60,903 + CSS 21,743，gzip 24,259，预算 122,880）；`verify:pack` 通过；`verify:perf` 通过（runtime 复测 `applyP95Ms=3.795`/`disposeP95Ms=5.084`/`mountUnmountLeakCount=0`/`idleCpuPercent=0`；UI 7.97ms 预算 120ms）；`verify:i18n` zh=167/en=167（used=126）；`vp check --deny-warnings` 0 warning/0 error；Vitest **31 文件 / 131 项**。
- **真机冒烟与发布**：本机 DSH `0.4.0-rc.2` 隔离真机 `host:smoke` **PASS（13,818ms）**（`spawn` provider + `prompt-fallback`、storageDomain 健康、无 bootstrap_failed）；tarball 隔离安装 PASS（10,431ms），Release URL 隔离安装 PASS（45,049ms）。PR [#1](https://github.com/xuanyuanchumo/dsh-pstack-plus/pull/1) squash 合并至 `main`（`038867f`），annotated tag `v0.11.0` 与 GitHub Release（`dsh-pstack-plus-0.11.0.tgz` 472,775 bytes / SHA256 `1893a90ff9a5db698e32d768517adb822f51ddf8892e5dcbd5dc16ce4a2431bd`、别名 `dsh-pstack-plus.tgz`、`SHA256SUMS`）已发布；证据见 `docs/05-验证与交付/22-实施路线图与风险登记.md` §0.4.1 与 21 §10。

## [0.10.0] — 2026-12-30

### Added
- **ADR-016 全方面审计与生命周期/韧性加固策略**：`docs/06-决策/ADR-016-全方面审计与生命周期韧性加固策略.md`（关闭顺序、迁移原子性、负缓存语义、轮询约束、Remote 超时回退、a11y/焦点/草稿保留，含权衡与后续边界）。
- **生命周期关闭编排**：新增 `src/host/lifecycle.ts` 的 `shutdownRuntime()`，`dispose` 时按「执行 disposer（异常隔离）→ 等待 components dispose → 写 `plugin.disposed` 日志 → `await logger.dispose()`」收敛，避免丢最终日志或卸载后写盘。
- **客户端可访问性基础样式**：`src/client/styles.css` 新增 `.psp-sr-only` 视觉隐藏类（供 SkillsTab 常驻 live region 与标签栏错误提示使用）。
- **测试（+4 文件 / +15 项）**：
  - `tests/hardening-core.test.mjs` 5 项：RoleStore v1 读路径同步迁移与 revision 一致、raw v1 `mutate` 原子合并与 `backupAvailable`、ModelCatalog 负缓存/去重/TTL/`invalidate`、Workflow `recordError` 落盘、`shutdownRuntime` 顺序与异常隔离。
  - `tests/hardening-resilience.test.mjs` 5 项：Delegation 解析期取消、无 `childId` 超时、`watch-pr` 轮询参数、ScriptService 轮询必须后台、无 `pid` 超时与 `pruneScratch` 非法日期。
  - `tests/client-a11y.test.tsx` 4 项：标签栏 APG 键盘导航、`RoleEntryRow` 当前路由候选、SkillsTab 慢响应/焦点/live region、RolesTab 预算切换保留草稿与 Toast 本地化。
  - `tests/client-remote.test.tsx` 追加 1 项：Remote 挂起超过 `REMOTE_TIMEOUT_MS` 自动回退 HTTP。

### Changed
- **版本同步 0.10.0**：`package.json`、`package-lock.json`、`dsh-plugin.json`、`src/shared/constants.ts`、`docs/doc-manifest.json` 与全部 38 篇既有文档 frontmatter（新增 ADR-016 后文档集 39 篇）；`tests/host-adapters.test.mjs`、`tests/ui-perf.test.tsx` fixture 同步。
- **性能基线刷新（0.10.0）**：bundle `84,729` bytes（code `60,791` + CSS `21,743`，gzip `24,212`）；runtime `applyP95Ms=3.85`、`disposeP95Ms=5.107`、`capabilityProbeP95Ms=0.003`、`rolesP95Ms=0.321`、`statusP95Ms=0.79`、`modelsP95Ms=0.245`、`skillCatalogViewMs=0.045`、`skillSearchMsPer60=0.0209`、`memoryDeltaMbAfter50Loops=0.057`、`subagentPrecheckP95Ms=0.039`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=9.83`（预算 120ms）。
- **文档同步**：README、docs/README、20 测试门禁、21 发布兼容与分支规范、22 路线图 §0.3 与 10/14/15/16/19 实现状态补充。

### Fixed
- **卸载日志竞态与卸载后写入**：原先关闭流程只 `flush()`，随后才写 `plugin.disposed` 且不 `dispose` logger；现由 `shutdownRuntime()` 统一编排，异常隔离且最后关闭日志器。
- **RoleStore v1 迁移竞态 / 假冲突 / 虚假备份标记**：迁移不再后台 `void persistMigration` 排队，读路径在锁内同步落盘并返回磁盘一致 revision；`mutate` 在同锁内先写迁移再应用变更，避免旧快照覆盖新变更；`backupAvailable` 真实检测 `models.json.bak`；新增 `auditMigrated` 与 `buildDraftIntent` 辅助。
- **ModelCatalog 失败重试超时与并发重复请求**：`loadDetail` 统一正向缓存、负缓存（`UNAVAILABLE` 10s / `NOT_FOUND` 30s）、在途 `detailInflight` 去重，`detailEpoch` 防 `invalidate` 后旧请求回填；`fetchDetail`/`resolveDetail` 共用。
- **委派可永久挂起与取消漏接**：宿主句柄无 `childId` 时仍调度 timeout（仅不调用 `cancelChild`）；角色异步解析完成后补 `req.signal?.aborted` 闸门返回 `PSTACK_DELEGATE_CANCELLED`。
- **脚本轮询契约不一致与边界**：`watch-pr` 的 `status_only:false` 进入轮询模式且 `interval_sec` 仅轮询允许（5–3600）；轮询要求 `background:true`，前台直接 `PSTACK_SCRIPT_ARG_INVALID`；`ScriptExecution` 去掉 `child.pid` 守卫始终调度超时并保留 `truncated`；`pruneScratch` 校验 `Date.UTC` 往返一致并仅在 `remove` 成功时计数；描述符/工具描述同步。
- **状态与资源细节**：`WorkflowService.recordError` 后补 `schedulePersist(sessionId)`；`doctor-checks-system.storageDirCheck` 用 `finally` 清理临时探测文件；`mapLimit` 钳制 `limit >= 1`。
- **客户端 Remote 挂起与 a11y/焦点/草稿**：`api.ts` 增加 3s `REMOTE_TIMEOUT_MS` 与 `raceRemote`（挂起/抛错回退 HTTP，外部 abort 仍抛 `ApiCallError`）；标签栏 APG roving tabindex + 左右循环 + Home/End；`RoleEntryRow` 当前路由始终入选项；切换预算保留未保存草稿并提示；`Button` 支持 `innerRef`、`Toast` 支持 `closeLabel`；SkillsTab 用 `AbortController` + 递增 `seq` 防慢响应覆盖、关闭恢复焦点、打开聚焦关闭按钮、常驻 live region 播报结果数。

### Verification
- `npm run verify` 全绿：build、静态门禁（`check-boundaries` 147 文件 0 error / 17 条 >300 行预警，均 ≤400 硬上限；`check-install` manifest 0.10.0 0 warning；`drift:check` clean；`check-docs` 39 篇 0/0）、`verify:client`（bundle 84,729 bytes，code 60,791 + CSS 21,743）、`verify:pack`（307 条目 tarball）、`verify:perf` 三项门禁（bundle gzip 24,212 预算 122,880；runtime 复测 `applyP95Ms=3.994`/`disposeP95Ms=5.1`/`mountUnmountLeakCount=0`/`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=9.83` 预算 120ms）、`verify:i18n` zh=167/en=167（used=126）、`vp check --deny-warnings` 0 warning/0 error（152 文件 fmt 全过）、Vitest **30 文件 / 124 项**。
- **隔离真机冒烟**：`npm run host:probe -- --strict` 识别 DSH `0.3.0-rc.5`（下界满足、无上界）；`npm run host:smoke` **PASS（13,688ms）**（`summary.plugin: version=0.10.0`、storageDomain、7 工具、60 技能、预设策略、客户端标题栏插槽、仓库入口）；`node scripts/host-smoke.mjs --install tests/artifacts/release/dsh-pstack-plus-0.10.0.tgz`（本地预构建 tarball）**PASS（11,296ms）**；`npm run host:github` 从真实 Release URL（`https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/download/v0.10.0/dsh-pstack-plus-0.10.0.tgz`）隔离宿主安装/启动/全量断言 **PASS（21,653ms）**。
- **GitHub 发布**：`main` 提交 `3b9ea7e60281cbcb85c2620a9a37c75ab851cf05` 与 annotated tag `v0.10.0`（远端 tag 对象 `7fd812c4859d98b9f7b70c873ff29303f7ab07f2`）已推送；GitHub Release `https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/tag/v0.10.0` 已创建并设为 latest，上传 `dsh-pstack-plus-0.10.0.tgz`（468,405 bytes，SHA256 `9ae3beaba03476b0708b8862aaceb9c64de9b50c091f87dfb9e5528412ef9b8a`）、稳定别名 `dsh-pstack-plus.tgz`（同 SHA256）与 `SHA256SUMS`；`latest/download/dsh-pstack-plus.tgz` 经 302 指向 v0.10.0 且返回 200（`Content-Length: 468405`）。
- **L6 / npm 状态**：L6 真实模型 e2e 仍因无模型凭据安全 SKIP；本机 `npm whoami` 未登录，npm registry 发布未执行，不宣称已上架 npm。

## [0.9.0] — 2026-12-30

### Added
- **仓库页「更新与 GitHub 超时排障」卡片（ADR-015）**：`src/client/tabs/RepoTab.tsx` 新增静态排障卡（零网络请求）：预构建 Release tarball 更新命令、`plugin-manager.config.githubConnectionTimeoutMs: 20000` 配置片段、SSH 443 `url.insteadOf` 重写命令（同时覆盖带/不带 `.git`）、`node scripts/github-update-doctor.mjs --profile desktop` 诊断命令；zh/en 各新增 9 个 i18n 键（合计 167 键，used=126）。
- **只读更新诊断脚本**：`scripts/github-update-doctor.mjs`（`npm run host:github-doctor -- --profile desktop`，支持 `--offline`/`--json`/`--timeout-ms`/`--spec`/`--dsh-home`）：解析 `cordis.patch.yml` / `cordis.yml` 的 `githubConnectionTimeoutMs` 与来源；读取 profile 依赖 spec、已安装版本及缺失状态；检测 `pnpm-workspace.yaml` `allowBuilds` 非布尔占位符（含行号/键/值）；识别 `url.*.insteadOf` 仓库重写；以宿主等价命令 `git -c credential.helper= ls-remote -- <repo> HEAD` 执行预检并在失败时探测 SSH 443 直连；不写任何文件，退出码 0/1/2 区分健康、待修复与参数错误。
- **ADR-015**：`docs/06-决策/ADR-015-DSH-GitHub更新预检超时与连接韧性策略.md`（宿主预检实现、本机实测定位、tarball/超时/SSH 443 三层修复、失败恢复、安全边界）。
- **测试**：`tests/github-update-doctor.test.mjs` 4 项（超时解析、`allowBuilds` 占位符检测、URL 重写识别、离线 CLI 干净/占位符/未安装 profile 报告与退出码）；`tests/client-component.test.tsx` 仓库页新增排障卡片断言；`scripts/lib/host-smoke-utils.mjs` 的 `client.repo_entry` 断言安装 bundle 含 `githubConnectionTimeoutMs`、`ssh.github.com:443`、`github-update-doctor.mjs`。

### Changed
- **版本同步 0.9.0**：`package.json`、`package-lock.json`、`dsh-plugin.json`（同步插槽/呈现描述含 `conversation.session.header.actions` 与仓库五标签）、`src/shared/constants.ts`、`docs/doc-manifest.json` 与全部 38 篇文档 frontmatter；`tests/host-adapters.test.mjs`、`tests/ui-perf.test.tsx` fixture 同步。
- **性能基线刷新（0.9.0）**：bundle `83,248` bytes（code `59,504` + CSS `21,562`，gzip `23,713`；较 0.8.0 gzip +5.95%、CSS +0.51%，均远低于 15% 容差与预算）；runtime `applyP95Ms=4.127`、`disposeP95Ms=5.044`、`capabilityProbeP95Ms=0.006`、`rolesP95Ms=0.299`、`statusP95Ms=0.507`、`modelsP95Ms=0.688`、`skillCatalogViewMs=0.050`、`skillSearchMsPer60=0.0242`、`memoryDeltaMbAfter50Loops=0.057`、`subagentPrecheckP95Ms=0.075`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=7.86`（预算 120ms）。
- **文档同步**：README 新增「更新与排障（v0.9.0 / ADR-015）」与已知限制更新；docs/README 索引；20 测试门禁、21 发布指南（GitHub 更新故障处置）、22 路线图 §0.2 与 R-18。

### Fixed
- **DSH Desktop 更新 `github:` 源码插件报 `dsh: connection to github.com timed out after 20000ms`**：确认宿主 `@deepseek-ai/dsh-plugin-manager` 在 pnpm 启动前以清理环境执行 `git ls-remote` 预检（`githubConnectionTimeoutMs` 默认 5000ms，profile 可覆盖），本机根因是 `github.com:443` HTTPS 链路超时/连接重置（20–21s 失败；偶发 2.16s 成功），且后续 `operation-qolMmC/pnpm.log` 显示 pnpm 自身 Git fetch 同样 `ETIMEDOUT`/`ECONNRESET`。采用三层修复：预构建 Release tarball 更新（URL 源免 Git 预检与构建授权）、`githubConnectionTimeoutMs: 20000`、SSH 443 `url.insteadOf` 重写；宿主等价预检重写后 5.19s/5.47s PASS。
- **本机 profile 修复**：备份后写入全局 git `url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf` 两条规则（带/不带 `.git`），实测宿主等价预检 5.42s PASS；备份并把 `C:\Users\86156\.dsh\profiles\desktop\pnpm-workspace.yaml` 第 25 行 `allowBuilds` 占位值 `set this to true or false` 修复为布尔 `true`；确认 profile 的 `cordis.patch.yml` 已配置 `githubConnectionTimeoutMs: 20000`。失败更新后 profile 一度缺失 `dsh-pstack-plus` 依赖/`node_modules/dsh-pstack-plus`，发布后恢复安装并验证，见下方 Verification。
- **诊断脚本识别未安装 profile**：`installed.present=false` 时报告「未安装，需要重新安装」并返回退出码 1，避免失败更新卸载旧版本后静默通过。

### Verification
- `npm run verify` 全绿：build、静态门禁（`check-boundaries` 143 文件 0 error/17 条 >300 行预警，均 ≤400 硬上限、无单行过长提示；`check-install` manifest 0.9.0 0 warning；`drift:check` clean；`check-docs` 38 篇 0/0）、`verify:client`（`dist/client.js` 83,248 bytes，code 59,504 + CSS 21,562）、`verify:pack`、三项性能门禁（0.9.0 基线，复测在预算与容差内）、i18n zh=167/en=167（used=126）、`vp check --deny-warnings` 0 warning/0 error、Vitest **27 文件 / 109 项**。
- **诊断实测**：修复前 `node scripts/github-update-doctor.mjs --offline --profile desktop` 报告 `pnpm-workspace.yaml:25` 非布尔占位符；修复后实时诊断：`githubConnectionTimeoutMs=20000`（来源 `cordis.patch.yml`）、insteadOf 已匹配、`allowBuilds` 无非法占位符、宿主等价预检 **PASS 5161ms**。
- **隔离真机冒烟**：`npm run host:smoke` **PASS（13,122ms）**（`client.repo_entry` 校验更新排障标记、`client.slots` 含 `conversation.session.header.actions`/`pstack-mode` 且 `pluginInputLeft=false`）；`npm run host:github` 从真实 Release URL 安装/启动/全量断言 **PASS（20,342ms）**；`node scripts/host-smoke.mjs --install github:xuanyuanchumo/dsh-pstack-plus#v0.9.0 --allow-build dsh-pstack-plus@https://codeload.github.com/xuanyuanchumo/dsh-pstack-plus/tar.gz/a9b616369da0db06be334703e8a16a06c4970d1a` 经真实宿主预检（SSH 443 重写）+ pnpm 拉取 + `prepare` 自包含构建 **PASS（63,343ms）**。
- **GitHub 发布**：`main` 提交 `a9b616369da0db06be334703e8a16a06c4970d1a` 与 annotated tag `v0.9.0` 已推送；GitHub Release `https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/tag/v0.9.0` 已创建并设为 latest，上传 `dsh-pstack-plus-0.9.0.tgz`（462,973 bytes，SHA256 `b90ad35f94841f70bcbed961f214b1d423ae7a141a12ab22e9a74bb3dc9c4f3f`）、稳定别名 `dsh-pstack-plus.tgz`（同 SHA256）与 `SHA256SUMS`；稳定别名与固定版本 URL 均返回 200（`Content-Length: 462973`）。
- **桌面 profile 恢复安装**：`dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus` exit 0（50.8s，真实宿主源码安装 + `prepare`），profile 依赖恢复 `github:xuanyuanchumo/dsh-pstack-plus`、`bundles` 含 `dsh-pstack-plus`、已安装版本 `0.9.0`；实时 `node scripts/github-update-doctor.mjs --profile desktop`：超时 20000ms（`cordis.patch.yml`）、已安装 `0.9.0`、insteadOf 已匹配、`allowBuilds` 无非法占位符、宿主等价预检 **PASS 4511ms**、退出码 0。
- **L6 / npm 状态**：L6 真实模型 e2e 仍因无模型凭据安全 SKIP；本机 `npm whoami` 未登录，npm registry 发布未执行，不宣称已上架 npm。

## [0.8.0] — 2026-12-29

### Changed
- **工作流模式开关迁移到项目会话视图标题栏（ADR-014）**：`ModeToggle` 唯一注册位由聊天输入区 `conversation.input.left` 改为 `conversation.session.header.actions`（`id: pstack-mode`, order 30；`list` + `session` scope，标准 props 含 `sessionId`），彻底移除输入区注册，零宿主私有 DOM 依赖；依据本机 DSH `0.3.0-rc.5` 实装源码确认该插槽存在，较新 KB 的 `conversation.session.panel.section` 在 0.3.0-rc.5 不存在（不作为当前基线）。缺插槽时开关不渲染，以 `/pstack-mode`、`/pstack-status` 与总览面板兜底，不回退输入区。
- **标题栏紧凑开关重设计**：28px 高、22×13 开关轨道 + 9px 滑块 + 标签（工作流/Workflow）+ 状态文本（读取…/已开启/已关闭/状态同步失败），与宿主 28px 面包屑齐平、不撑高标题栏；`aria-pressed`/`aria-busy`/按 locale 使用 `：` 或 `: ` 的 `aria-label`/`title`；错误 `role=alert` 视觉隐藏播报 + 按钮短文案，POST 失败保留旧状态并可直接重试；深浅色与 `prefers-reduced-motion` 保持；i18n 无新增 key（zh/en 各 158 键，used=117）。
- 版本同步 `0.8.0`：`package.json`、`package-lock.json`、`dsh-plugin.json`、`src/shared/constants.ts`、`docs/doc-manifest.json` 与全部 37 篇文档 frontmatter；`tests/host-adapters.test.mjs`、`tests/ui-perf.test.tsx` fixture 同步。
- 性能基线刷新（0.8.0）：bundle `79,145` bytes（code `55,517` + CSS `21,452`，gzip `22,381`）；runtime 因本轮环境负载重采 `applyP95Ms=8.251`、`disposeP95Ms=8.03`、`capabilityProbeP95Ms=0.012`、`rolesP95Ms=0.453`、`statusP95Ms=0.889`、`modelsP95Ms=0.898`、`skillCatalogViewMs=0.073`、`skillSearchMsPer60=0.0391`、`memoryDeltaMbAfter50Loops=0.063`、`subagentPrecheckP95Ms=0.061`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=13.09`（预算 120ms）。无 host 运行时逻辑改动，均远低于预算。

### Fixed
- **POST 在途切会话导致开关永久禁用**：切换会话清理时中止在途 POST 并在新 effect 复位 `busy`/`busyRef`；POST 收尾仅在 `postCtrl.current === ctrl` 时复位 busy，避免旧会话/旧代请求覆盖新会话状态。
- **GET/POST `A→B→A` 迟到响应串状态**：GET 与 POST 的 `then/catch/finally` 同时校验 `ctrl.signal.aborted`、`alive`、`currentSid` 与 `postCtrl` 身份，旧 A 请求的迟到响应/收尾不会覆盖重新进入的 A 会话。
- **POST 缺少取消与同帧重复提交**：新增 POST `AbortController`（卸载/会话切换中止并清理）与 `busyRef` 同步防重入。
- **错误态与 i18n 细节**：GET 失败时按钮显示“状态同步失败”而非停留“读取…”，详细错误码/关联 ID 保留在 `title`；`aria-label` 不再在英文 locale 使用全角中文冒号；`role=alert` 改为视觉隐藏样式避免标题栏被错误文本撑宽。

### Added
- **ADR-014**：`docs/06-决策/ADR-014-工作流模式开关迁移至会话视图标题栏.md`（插槽实证、候选对比、UX/a11y 规格、GET/POST 生命周期与降级）。
- **测试**：`tests/client-component.test.tsx` 11 项（ModeToggle 9 项：新增 POST 失败可重试、POST 防重入+会话切换中止/复位 busy、GET `A→B→A` 隔离；原卸载 abort/session 竞态保留）；`tests/client-slots.test.mjs` 断言注入新插槽且 bundle 不含 `conversation.input.left`；`scripts/lib/host-smoke-utils.mjs` 真机冒烟校验新插槽字符串且旧输入区插槽不存在。
- **文档**：`docs/doc-manifest.json` 与全部 37 篇文档统一 0.8.0；同步 FR-UI-03、FR-SKILL-06、用户场景、边界、领域模型、研究 02/03、11/12/14/16/19/20/21/22、README 与 docs/README。

### Verification
- `npm run verify` 全绿：build、静态门禁（边界 141 文件 0 error / 17 条 >300 行预警（400 硬上限全过）、安装 manifest 0.8.0 0 warning、上游漂移 clean、docs 37 篇 0/0）、客户端确定性校验（`dist/client.js` 79,145 bytes，code 55,517 + CSS 21,452）、`verify:pack`（306 条目 tarball 必备文件齐全）、三项性能门禁（bundle/perf/UI 0.8.0 基线；复测 `applyP95Ms=11.181`、`disposeP95Ms=10.505`、UI `13.09ms` 均在容差与预算内）、i18n zh=158/en=158（used=117）、`vp check --deny-warnings` 0 warning/0 error、Vitest **26 文件 / 105 项**。
- **隔离真机冒烟**：`host:smoke` 隔离真实宿主（DSH `0.3.0-rc.5`，本地 `file:` 安装）**PASS（16.2s）**：`client.slots` 断言 `conversation.session.header.actions` 存在且隔离 profile 中实际安装的插件 bundle 无 `conversation.input.left`（`pluginInputLeft=false`）；本地预构建 tarball 安装冒烟 **PASS（13.2s）**。
- **GitHub 发布**：`main` 发布提交 `804b8511e7ffe779a59e8c539be89cac0c5060de`（squash 自 `d0e1787`，树 `c3b62564c1ee876fa4b2db6fb0b85f21282194af` 与本地一致；本机 git HTTPS 不稳定，经 GitHub Git Data API 推送）与 annotated tag `v0.8.0`（远端 tag 对象 `c9a8bec5b7a401f8096071739def1fb917809944`）已推送远端；GitHub Release `https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/tag/v0.8.0` 已创建并设为 latest，上传 `dsh-pstack-plus-0.8.0.tgz`（457,496 bytes，SHA256 `2abfadc1045d61052c96bc656948567a36a4deadd8ca7c1353adbaf424b0f029`）、稳定别名 `dsh-pstack-plus.tgz`（同 SHA256）与 `SHA256SUMS`。
- **GitHub 真机验证**：`npm run host:github` 从真实 Release URL（`https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/download/v0.8.0/dsh-pstack-plus-0.8.0.tgz`）在隔离真实宿主安装/启动/全量断言 **PASS（27.3s）**：`summary.plugin=0.8.0`、`client.slots`（新插槽存在、安装插件 bundle 无 `conversation.input.left`）、storageDomain、Typert Remote、doctor、skills 60/9 角色、API 守卫、日志无 `bootstrap_failed`；`https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz` 返回 200（`Content-Length: 457496`），线上资产 digest 与 `SHA256SUMS` 一致。
- **L6 / npm 状态**：L6 真实模型 e2e 仍因无模型凭据安全 SKIP；本机 `npm whoami` 未登录，npm registry 发布未执行，不宣称已上架 npm。

## [0.7.0] — 2026-12-29

### Added
- **DSH GitHub 安装双路径（ADR-013）**：
  - **推荐：预构建 Release tarball**：`dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz`（免构建授权、免 npm 账号；版本化资产 `dsh-pstack-plus-0.7.0.tgz`、稳定别名 `dsh-pstack-plus.tgz`、`SHA256SUMS`）。
  - **可选：固定版本源码**：`dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus#v0.7.0`，需在 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 写入 pnpm 提示的精确键（如 `dsh-pstack-plus@git+<url>#<sha>` 或 `dsh-pstack-plus`）。
- **`prepare` 自包含构建脚本**：`scripts/prepare-git-install.mjs`（`package.json` 新增 `"prepare"`），顺序执行 `build-skills.mjs` → `typescript/bin/tsc -p tsconfig.json` → `vite-plus/bin/vp build`，支持 `--plan` 只读输出 `{root,steps,outputs}`，构建后校验 `dist/host/index.js`、`dist/client.js`、`skills/dist/manifest.json`，缺 devDependencies 时给出改用 tarball 的明确提示。
- **预构建打包与校验**：`scripts/pack-release.mjs`（`npm run pack:release`），经 Node 直接调用 `npm-cli.js` 执行 `npm pack`（规避 Windows `npm.cmd` `EINVAL`），校验 tar 必备条目并生成版本化 tgz、稳定别名与 `SHA256SUMS`；`verify:pack` 纳入 `npm run verify`。
- **真机 GitHub 安装冒烟**：`scripts/host-github-smoke.mjs`（`npm run host:github`，按 `package.json` 版本与 `repository.url` 推导 Release tarball URL，可用 `PSTACK_GITHUB_SPEC` 覆盖）；`scripts/host-smoke.mjs` 新增 `--install <spec>`（本地 tgz/目录、远程 URL、`github:`、`git+...`）与 `--allow-build <pnpm-key>`（仅写隔离 profile 的 `pnpm-workspace.yaml`）；未授权失败提示会保留并提取 pnpm 给出的精确 `allowBuilds` 键。
- **仓库页安装指引与元数据**：`RepoTab` 新增「从 GitHub 安装」卡片（稳定别名 tarball 命令、固定版本源码命令、`allowBuilds` 提示，静态文本零网络请求）；`src/shared/constants.ts` 新增 `PROJECT_LATEST_TARBALL_URL`，`summary.plugin.repository` 新增可选 `releaseTarballUrl`；i18n 扩至 zh/en 各 158 键（used=117）。
- **门禁与测试**：`tests/git-install.test.mjs`（2 项：prepare `--plan` 与发布文件/脚本契约、README/host-smoke 参数可发现性）；`check-install.mjs` 增补 `files` 含 `dist`/`skills/dist`、`prepare` 脚本、发布脚本文件存在、GitHub `repository.url`；`client-component` 与 `api` 测试断言安装命令与 `releaseTarballUrl`。
- **文档**：新增 `docs/06-决策/ADR-013-GitHub源码安装与预构建Release资产策略.md`；文档集 36 篇统一 0.7.0，更新 `docs/README.md`、README、11/16/17/19/20/21/22 号文档与 manifest。

### Changed
- 版本同步 `0.7.0`：`package.json`、`package-lock.json`、`dsh-plugin.json`、`src/shared/constants.ts`、`docs/doc-manifest.json` 与全部文档 frontmatter；`tests/host-adapters.test.mjs`、`tests/ui-perf.test.tsx` fixture 同步。
- 性能基线刷新（0.7.0）：bundle `78,082` bytes（code `55,041` + CSS `20,888`，gzip `22,156`）；runtime `applyP95Ms=3.948`、`disposeP95Ms=4.958`、`capabilityProbeP95Ms=0.007`、`rolesP95Ms=0.263`、`statusP95Ms=0.571`、`modelsP95Ms=0.785`、`skillCatalogViewMs=0.059`、`skillSearchMsPer60=0.0386`、`memoryDeltaMbAfter50Loops=0.057`、`subagentPrecheckP95Ms=0.059`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=6.43`（预算 120ms）。
- 边界门禁：`check-boundaries` 141 文件 0 error / 17 条 >300 行预警（400 硬上限全过）；文档 36 篇 0 error/0 warning；i18n zh=158/en=158（used=117）；Vitest 26 文件 / 102 项。

### Fixed
- `pack-release.mjs` 在 Windows 下直接 `spawnSync('npm.cmd')` 报 `EINVAL`：改为优先用 `process.execPath` + 解析到的 `npm-cli.js`，仅兜底 `cmd.exe /d /s /c npm.cmd`。
- `host-smoke` 远程/源码安装失败时错误尾部截断会丢失 pnpm 键：失败消息保留尾部 700 字符并正则提取 `allowBuilds` 键及 `--allow-build` 复现提示。
- 本地 git 安装预检 bug 修复前置验证：源码 spec 不再要求本地 `dist` 产物（仅本地 `file:` spec 预检查），tarball 安装支持本地路径自动转绝对路径。

### Verification
- `npm run verify` 全绿：build、静态门禁（边界 141 文件 0 error/17 warnings、安装 manifest 0.7.0、漂移、docs 36 篇 0/0）、客户端确定性校验、`verify:pack`（306 条目 tarball 必备文件齐全）、三项性能门禁（0.7.0 基线）、i18n、`vp check --deny-warnings` 0 warning/0 error、Vitest **26 文件 / 102 项**。
- 沙箱/真机：`node scripts/host-probe.mjs --strict` 识别 DSH `0.3.0-rc.5`；`host:smoke`（本地 `file:`）PASS；`host:smoke --install tests/artifacts/release/dsh-pstack-plus-0.7.0.tgz` 预构建 tarball 隔离真机 PASS（9.2s）；`host:smoke --install "git+file:///.../psp-local-git.git#<sha>" --allow-build "<pnpm 精确键>"` 本地 git 源码 `prepare` + `allowBuilds` 隔离真机 PASS（38.0s），未带授权时按预期被 pnpm 拒绝并输出精确键。
- **GitHub 发布**：`main` 发布提交 `002c645`（squash，本机 git HTTPS 被重置，经 GitHub Git Data API 推送，远端树与本地 `180c449` 一致；随后文档证据提交 `a552474`）与 annotated tag `v0.7.0` 已推送远端；GitHub Release `v0.7.0` 已创建并上传 `dsh-pstack-plus-0.7.0.tgz`（454,381 bytes，SHA256 `5fc6a655e8f96b9a453ccac181c7222426d7b9f388352be8c12ae778b222ce09`）、`dsh-pstack-plus.tgz`、`SHA256SUMS`。
- **GitHub 真机验证**：`npm run host:github` 从真实 Release URL 在隔离宿主安装/启动/全量断言 **PASS（154.1s）**（`summary.plugin=0.7.0`、`summary.repo_info`、storageDomain、Typert Remote、doctor、skills 60/9 角色、API 守卫、日志无 `bootstrap_failed`）；`https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz` 返回 200，线上 `SHA256SUMS` 与本地一致。
- **L6 / npm 状态**：L6 真实模型 e2e 仍因无模型凭据安全 SKIP；本机 `npm whoami` 未登录，npm registry 发布未执行，不宣称已上架 npm。

## [0.6.0] — 2026-12-29

### Added
- **GitHub 仓库与发布入口**：公开仓库 `https://github.com/xuanyuanchumo/dsh-pstack-plus`；`package.json` 增加 `repository`/`homepage`/`bugs`；客户端头部新增 GitHub 图标外链（可访问 `aria-label`/`title` 双语）。
- **仓库信息页（第 5 标签 `repo`，ADR-012）**：`src/client/tabs/RepoTab.tsx` 展示仓库 slug、作者、插件版本、MIT 许可证、上游 pstack 版本/commit，并提供仓库、Releases、Issues、作者主页、README、CHANGELOG、docs 目录七个入口；仅使用编译期静态常量，零网络请求、不读凭据/会话。
- **外链安全组件**：`src/client/ExternalLink.tsx`（含 GitHub 图标）统一 `target="_blank"` + `rel="noopener noreferrer"`，恒定白名单 URL；新增 `.psp-repo-*` 响应式样式（≤520px CTA 全宽）。
- **仓库元数据接口**：`shared/constants.ts` 增加 `PROJECT_OWNER`/`PROJECT_OWNER_URL`/`PROJECT_GITHUB_URL`/`PROJECT_RELEASES_URL`/`PROJECT_ISSUES_URL`/`PROJECT_LICENSE`；`summary.plugin` 新增 `license` 与 `repository:{owner,url,ownerUrl,releasesUrl,issuesUrl}`（向后兼容可选字段）。
- **完整 zh/en 客户端本地化**：`TFunc` 支持 `{var}` 占位符插值；`OverviewTab`、`RolesTab`、`SkillsTab`、`DoctorTab`、`RoleEditor`、`ui.tsx` 中硬编码中文全部迁入 `i18n.ts`（zh/en 各 151 键，used=110），英文 locale 不再中英混排。
- **文档**：新增 `docs/06-决策/ADR-012-仓库链接入口与外部链接安全策略.md`；文档集 35 篇统一 0.6.0；同步 11/16/17/19/20/21/22 号文档、docs/README、README 与 GitHub release 链接。

### Changed
- 版本同步 `0.6.0`：`package.json`、`package-lock.json`、`dsh-plugin.json`、`src/shared/constants.ts`、docs manifest 与全部文档 frontmatter；`tests/ui-perf.test.tsx` fixture 与 `host-adapters` 版本断言同步。
- 性能基线刷新：bundle `75,066` bytes（code `52,569` + CSS `20,367`，gzip `21,147`）；runtime `applyP95Ms=4.008`、`disposeP95Ms=4.985`、`capabilityProbeP95Ms=0.005`、`rolesP95Ms=0.351`、`statusP95Ms=0.444`、`modelsP95Ms=0.773`、`skillCatalogViewMs=0.058`、`skillSearchMsPer60=0.0266`、`memoryDeltaMbAfter50Loops=0.057`、`subagentPrecheckP95Ms=0.052`、`mountUnmountLeakCount=0`、`idleCpuPercent=0`；UI `overviewFirstRenderP95Ms=7.93`（预算 120ms）。
- 边界门禁：`check-boundaries` 137 文件 0 error / 17 条 >300 行预警（400 硬上限全过）；文档 35 篇 0 error/0 warning。

### Fixed
- **可观测性卸载/刷盘竞态**：`ObservabilityService` 新增 `disposed` 写入闸门，`dispose()` 先关闭写入再 `flush()`；`flush()` 在未 `init()` 时也等待已排队链（含日志 append）收敛，修复日志写入与临时目录/卸载清理竞态（`ENOTEMPTY`）；`tests/app-observability.test.mjs` 增加 dispose 后不落盘断言。
- **测试对齐**：`client-component.test.tsx` 更新为五标签并断言头部 GitHub 入口、仓库页入口及全部外链安全属性；`api.test.mjs` 断言 `summary.plugin.repository`/`license`；`host-smoke` 新增 `summary.repo_info`、`client.repo_entry`。

### Verification
- `npm run verify` 全绿：build（skills 60/2/22 compiledHash `91b931da52d5`、tsc、`vp build`）、静态门禁（边界 137 文件 0 error / 17 warnings、install manifest 0.6.0、drift OK、docs 35 篇 0/0）、客户端确定性校验（`dist/client.js` 75,066 bytes / code 52,569 / CSS 20,367 / v0.6.0）、三项性能门禁（bundle gzip 21,147 ≤122,880、CSS 20,367 ≤25,600、runtime/UI 基线全过）、i18n（zh=151/en=151 used=110）、`vp check --deny-warnings`（0 warning/0 error/0 type error）、Vitest **25 文件 / 100 项**。
- `node scripts/host-probe.mjs --strict` 与 `npm run host:smoke` 真机隔离测试通过（断言新增 `summary.repo_info`、`client.repo_entry`）。
- **GitHub 发布**：`main` 已推送 `origin`，annotated tag `v0.6.0` 与 GitHub Release 已创建（含本 CHANGELOG 摘要与验证说明）。
- **L6 / npm 状态**：L6 真实模型 e2e 仍因无模型凭据安全 SKIP（`PSTACK_E2E_LIVE=1 npm run host:e2e`）；本机 `npm whoami` 未登录，npm registry 发布未执行，配置 npm 凭据后可执行 `npm run build && npm publish`。

## [0.5.0] — 2026-12-29

### Added
- **会话状态接入宿主 `storageDomain`（ADR-010 前置/存储闭环）**：`src/host/storage/session-domain.ts` 定义域 `pstack_plus_sessions`（version 1、表 `sessions`、`per-record`、`backup-and-skip`、严格 schema 校验、`close()` 幂等）；`host/index.ts` 以可选能力方式打开域并注入 `WorkflowStore`，组合根 `host/assembly.ts` 提供 `storageBackend` 动态 getter；`WorkflowStore` 域主存 + 文件侧车镜像/回退、双后端失败返回 `PSTACK_STATE_IO`、坏记录 backup-and-skip、attach 时按 `updatedAt` 双向合并迁移；doctor 新增 `storage.domain` 检查，summary 暴露 `storage` 状态。
- **Typert Remote 数据通道（ADR-009）**：`host/remote-service.ts` 注册 `pstackPlus` 命名空间（`read`/`write`，严格 codec、路由白名单、独立 80/40 令牌桶、64KiB body、query ≤8 键/单值≤512、ui 关闭 404、只读写 403、错误统一 `PSTACK_INTERNAL`）；客户端 `remote-transport.ts` 贡献 `{package, descriptors}` 并 Remote 优先、传输失败自动回退本地 HTTP，应用级错误不回退；仓库新增 `tests/remote-service.test.mjs`、`tests/client-remote.test.tsx`。
- **委派预设能力策略与降级收敛（ADR-010）**：`host/adapters/preset-policy.ts` 与 5s TTL `preset-cache.ts` 探测宿主 agentPreset 与 fork provider 能力；`spawn` provider 不支持 preset 时显式收敛为 `prompt-fallback` 并在 summary/doctor/工具 header 标注原因；`PERSONA_PRESETS` 维持 `poteto-agent` / `comment-sicko` / `pstack-readonly`。
- **L7 性能门禁与 L6 真实模型 e2e 脚本（ADR-011）**：新增 `scripts/perf-metrics.mjs`（apply/dispose/leak/probe/roles/status/models/skills/memory/precheck/idleCpu，带绝对预算、1.5× 回归与 2ms 计时噪声垫）、`scripts/ui-perf.mjs`（Overview 首屏 p95 ≤120ms）、`scripts/e2e-live.mjs`（`PSTACK_E2E_LIVE=1` + 模型凭据门控，未配置安全 SKIP）；`tests/baselines/{perf,ui-perf,bundle-size}.json` 入库并由 `verify:perf` 校验；`npm run perf:update` 一键刷新。
- **全仓格式化门禁**：`vp check --deny-warnings` 纳入 `vp fmt` 检查（140 文件），`verify` 顺序扩为 build → static → client → perf → i18n → lint → test。
- **文档与 ADR**：新增 ADR-009（Typert Remote 优先与 HTTP 降级）、ADR-010（委派预设原生边界与降级收敛）、ADR-011（L7 基线与 L6 e2e 门禁），文档 34 篇统一 0.5.0；更新 `docs/README`、架构/存储/适配/角色/脚本/UI/安全/性能/生命周期/测试/路线图文档与 README；`dsh-plugin.json` 权限说明同步 storageDomain 域与 Remote 通道。

### Changed
- **超 400 行文件拆分与边界门禁**：`doctor-service.ts` 拆出 `doctor-types/checks-system/checks-runtime`；`host/index.ts` 拆出 `assembly.ts`；`host-smoke.mjs` 拆出 `lib/host-smoke-utils.mjs`；`tests/script.test.mjs` 拆出 `helpers/script-fixtures.mjs` 与 `script-service.test.mjs`；`delegation-service.ts` 拆出 `delegation-spawn.ts`；`perf-metrics.mjs` 拆出 `lib/perf-runtime.mjs`；`check-boundaries` 135 文件 **0 error**（16 条 >300 预警，400 硬上限全过）。
- **生命周期健壮性**：`WorkflowStore` 新增 `drain()`，`detachDomain()` 先排空在途落盘/迁移任务再关闭域句柄，避免卸载竞态与临时目录清理 `ENOTEMPTY`；`errorText` 统一安全错误字符串化，消除 `no-base-to-string` 告警。
- 版本同步 0.5.0：`package.json`、`package-lock.json`（原 0.3.0）、`dsh-plugin.json`、`src/shared/constants.ts`、docs manifest 与全部 frontmatter；`package.json` 新增 `perf:runtime` / `perf:ui` / `perf:update` / `verify:perf` / `host:e2e`。

### Fixed
- **真实宿主冒烟断言扩展并实跑通过**：`waitForApi` 增加 `storage.backend=storageDomain` 与 `capabilities.typertRemote=true`；新增 `summary.preset_strategy`（`prompt-fallback`）、`summary.storage_domain`、`doctor.storage_domain=ok`、`doctor.presets`、客户端 bundle `remote_transport`、`storage.domain_opened` / `remote.service_registered` 日志断言。
- 修复 `check-install` 拆分后仅扫描 `dist/host/index.js` 导致误判环境变量使用的问题（合并扫描 `dist/host/index.js` + `dist/host/assembly.js`）。
- 修复 `assembly.ts` 的 `Settings` 导入来源与未使用导入；`workflow-store.ts` / `host/index.ts` 未使用变量与类型转换问题，`vp check --deny-warnings` 达到 0 warning / 0 error / 0 type error。

### Verification
- `npm run verify` 通过：`check-boundaries` 135 文件 0 error / 16 warnings（>300 行预警，0 超 400）；`check-install` manifest 0.5.0；`drift-check` OK；`check-docs` 34 篇 0/0；`verify:client` `dist/client.js` 60,546 bytes / code 39,620 / CSS 18,875 / v0.5.0；`verify:perf` bundle gzip 16,681 ≤122,880、CSS 18,875 ≤25,600、runtime 与 UI p95 7.5ms ≤120ms 全过；`verify:i18n` zh=69/en=69（used=54）；`verify:lint` 140 文件格式正确、131 文件 0 warning/0 error；Vitest **25 文件 / 100 项**通过。
- `node scripts/host-probe.mjs --strict`：识别 DSH `0.3.0-rc.5` 且兼容（仅下界、无上界）。
- `npm run host:smoke`：PASS（10,884 ms，隔离 `DSH_HOME`）——summary v0.5.0、storageDomain 后端、16 项能力（含 `storageDomain`/`typertRemote`）、预设策略 `prompt-fallback`、doctor `storage.domain`/`presets` 检查、客户端 bundle Remote transport、日志 `storage.domain_opened`/`remote.service_registered`、60 技能、7 工具、9 角色、403 源校验、无 `bootstrap_failed`。
- 基线数值：`applyP95Ms=4.338`、`disposeP95Ms=5.394`、`capabilityProbeP95Ms=0.006`、`rolesP95Ms=0.348`、`statusP95Ms=0.623`、`modelsP95Ms=0.744`、`skillCatalogViewMs=0.091`、`skillSearchMsPer60=0.0291`、`memoryDeltaMbAfter50Loops=0.067`、`subagentPrecheckP95Ms=0.284`、`idleCpuPercent=0`、`overviewFirstRenderP95Ms=7.5`。
- **L6 真实模型 e2e 未执行**：本机仅 `DSH_POCKET_PASSWORD`，无 `DEEPSEEK_API_KEY`/`DSH_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY`；`node scripts/e2e-live.mjs --json` 返回 `{ok:true, skipped:true, reason:'未设置 PSTACK_E2E_LIVE=1...'}`，已有门控脚本与契约测试，待提供凭据后执行 `PSTACK_E2E_LIVE=1 npm run host:e2e`。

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