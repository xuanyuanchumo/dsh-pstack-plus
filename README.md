# dsh-pstack-plus

[![GitHub](https://img.shields.io/badge/GitHub-xuanyuanchumo%2Fdsh--pstack--plus-181717?logo=github)](https://github.com/xuanyuanchumo/dsh-pstack-plus)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/xuanyuanchumo/dsh-pstack-plus)](https://github.com/xuanyuanchumo/dsh-pstack-plus/releases)

把 [backnotprop/pstack](https://github.com/backnotprop/pstack)（cursor/plugins 的独立镜像，pstack `0.15.51`，镜像提交 `8b6f0a1`）原生插件化到 **DeepSeek Harness（DSH）** 的下一代实现。`plus` 的含义不是堆功能，而是把社区移植中尚未闭环的环节一次做完整：技能适配编译、角色路由、子代理编排、会话工作流状态（storageDomain 主存 + 文件侧车）、Typert Remote 优先 + 本地 HTTP 降级、脚本运行器与 doctor、可解释配置 UI、统一错误与日志、无宿主上界兼容、完整生命周期与热更新、L7 性能基线与 L6 真实模型 e2e 门控。

> **当前阶段：v0.11.0 已发布（[GitHub Release v0.11.0](https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/tag/v0.11.0)，PR [#1](https://github.com/xuanyuanchumo/dsh-pstack-plus/pull/1) 合并至 `main`，tag `v0.11.0` 指向 `038867f`；Release 含预构建 tarball、稳定别名与 `SHA256SUMS`，Release URL 隔离真机安装 PASS）。** 仓库地址：[https://github.com/xuanyuanchumo/dsh-pstack-plus](https://github.com/xuanyuanchumo/dsh-pstack-plus)（GitHub Releases / Issues 已开放）。本轮按文档集做第二轮全方面审计并加固（ADR-017）：ScriptJobRunner 取消宽限兜底与预中止顺序（取消不再被误判 `timed_out`、无 `close` 也会收敛）；storageDomain 句柄代际归属（旧代际 detach 不误关新句柄、关闭恰好一次）；ModelCatalog `snapshot`/`policy` 序号防迟到旧响应污染并清理 `inflight`；Observability metrics 写盘失败恢复 `dirty` 重试；Doctor 探测临时文件无条件清理；`ScriptService.dispose()` 幂等且关闭后拒绝新任务（失败摘要纯函数拆分至 `script-job-summary.ts`）；客户端 Remote invoker 按引用注销（多实例/HMR 不互清）与 `createClient().apply` 无 `slots` 时的清理泄漏修复。工具链为 **TypeScript + React 18 + Vite 8（Vite+ 内置 Rolldown）+ Vitest 5.1.2 + Vite+ 1.12**；`vp check --deny-warnings`（含全仓 fmt）0 warning/0 error；Vitest **31 文件 / 131 项**；bundle **84,841 bytes**（code 60,903 + CSS 21,743，gzip 24,259）；`tests/baselines/` 维护 `bundle-size.json` / `perf.json` / `ui-perf.json` 三项基线；隔离真实宿主（当前验证 DSH `0.4.0-rc.2`，历史基线 `0.3.0-rc.5`）冒烟覆盖 storageDomain、Typert Remote、预设策略（0.4.0-rc.2 `spawn` provider 支持 preset 但宿主预设注册表为空 → `prompt-fallback`）、doctor、客户端会话视图标题栏插槽、仓库入口与 GitHub 安装路径。面板包含 GitHub 头部快捷入口 + 仓库信息页（第 5 标签，含安装与更新排障卡片），所有客户端标签页完成 zh/en 双语（各 167 键）。文档集 **40 篇**。L6 真实模型 e2e 已提供门控脚本（`npm run host:e2e`），本机无模型凭据时安全 SKIP。偏差与剩余限制见 [`docs/05-验证与交付/22-实施路线图与风险登记.md`](docs/05-验证与交付/22-实施路线图与风险登记.md)。

## 已实现能力（v0.11.0）

| 面 | 内容 |
| --- | --- |
| 审计加固（0.11.0） | **脚本取消**：`cancel()` 清除超时并走独立取消宽限兜底，无 `close` 句柄也按 `cancelled` 收敛、保留脱敏摘要，预中止信号不再被超时覆盖；**脚本关闭**：`ScriptService.dispose()` 幂等置位后拒绝新任务，避免卸载窗口拉起孤儿进程；失败摘要纯函数拆分至 `script-job-summary.ts`；**存储域代际**：`detachDomain(expected)` 仅卸载自身代际句柄，旧代际清理不误关新域；**目录缓存**：`invalidate` 清 `inflight` + `snapshotSeq`/`policySeq` 防旧响应回填；**观测**：metrics 写盘失败恢复 `dirty` 重试；**资产清理**：Doctor 探测临时文件 `finally` 无条件删除；**客户端**：Remote invoker 按引用注销防 HMR/多实例误清，`apply` 无 `slots` 时也执行清理并拦截迟到注册；ADR-017 |
| 审计加固（0.10.0） | **生命周期关闭**：`shutdownRuntime()` 统一 disposer → components → `plugin.disposed` → logger dispose，异常隔离；**持久化**：RoleStore v1 同步迁移/真实备份检测、Workflow `recordError` 落盘、Doctor 临时文件清理；**模型/委派/脚本**：ModelCatalog 负缓存+在途去重+失效 epoch、Delegation 取消闸门与无 `childId` 超时、`watch-pr` 轮询参数与后台约束、无 `pid` 脚本超时/`pruneScratch` 校验；**客户端**：Remote 3s 回退 HTTP、标签栏 APG 键盘导航、RoleEditor 当前路由候选、切换预算保留草稿、Toast/SkillsTab 可访问性与竞态修复；ADR-016 |
| GitHub 更新韧性（0.9.0） | **预构建 Release tarball 更新（推荐）**：`dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz`（URL 源，不触发 Git 预检、无需构建授权）；`github:` 源码更新三层修复：`plugin-manager.config.githubConnectionTimeoutMs` 调到 20000–30000、HTTPS 抖动时用 `url.<ssh://git@ssh.github.com:443/...>.insteadOf` 重写（同时覆盖宿主预检与 pnpm 拉取）、修正 `allowBuilds` 精确布尔键；仓库页新增「更新与 GitHub 超时排障」静态卡片；只读诊断 `npm run host:github-doctor -- --profile desktop`（超时配置/`allowBuilds` 占位符/URL 重写/宿主等价预检，支持 `--offline`/`--json`）；ADR-015 |
| 会话视图模式开关（0.8.0） | `ModeToggle` 唯一注册在项目会话视图标题栏 `conversation.session.header.actions`（id `pstack-mode`, order 30，ADR-014），**不再注册**聊天输入区 `conversation.input.left`；28px 紧凑开关（轨道+滑块+标签+状态）与宿主标题栏齐平；`aria-pressed`/`aria-busy`/按 locale 的 `aria-label`/`title`/错误 `role=alert`；GET/POST `AbortController`、`busyRef` 防重入、会话切换 busy 复位、GET/POST `A→B→A` 迟到响应隔离；缺插槽时以 `/pstack-mode`、`/pstack-status` 与总览面板兜底 |
| GitHub 安装（0.7.0） | **预构建 Release tarball（推荐）**：`dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz`；**固定版本源码**：`dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus#v0.11.0`（需 `allowBuilds` 允许 `dsh-pstack-plus`）；`prepare` 自包含构建（skills → tsc host → vp build）；`pack:release` 产出 `dsh-pstack-plus-<version>.tgz`、稳定别名 `dsh-pstack-plus.tgz` 与 `SHA256SUMS`；`host:github` 在隔离真实宿主验证 GitHub 安装（ADR-013） |
| 宿主适配 | Cordis 单挂载层；`engines.dsh` 仅设下界（`>=0.3.0-rc.5 \|\| >=0.4.0-alpha.1 \|\| >=0.5.0-0`）不设上界；组合根 `host/assembly.ts`；探测 14 项基础能力 + `personaPrompts` / `typertRemote` 动态位；当前真机 DSH `0.4.0-rc.2` 已探测到 `spawnProvider`（provider=spawn，支持 preset 但宿主预设注册表为空）；按面 fail-soft 降级；低于下界进入只读模式 |
| 工具（7） | `pstack_setup`、`pstack_roles`、`pstack_models`、`pstack_subagent`、`pstack_interrupt`、`pstack_script`、`pstack_status` |
| 命令（4） | `/pstack-mode`、`/pstack-doctor`、`/pstack-status`、`/pstack-roles` |
| 技能 | 60 个上游技能（22 playbook、2 代理 persona）经构建期 DSH 适配编译与漂移门禁；仅 `setup-pstack` 可被模型自动调用，其余 59 个 manual-only |
| 角色路由 | 9 个规范角色，支持显式 / `auto` / `inherit-parent` 与面板多席；预算偏移 `large 0 / medium -1 / small -2`，effort 阶梯 `low < medium < high < xhigh`，强制与宿主模型策略求交 |
| 配置存储 | `$DSH_HOME/pstack-plus/models.json`：schema 校验、v1→v2 迁移、文件锁、CAS revision、原子写、3 代备份、损坏隔离与 repair |
| 委派编排与预设 | 容量/深度准入、超时与取消、无孤儿记录台账、仅祖先权限中断；**预设能力感知（ADR-010）**：`preset-policy` 仅在 provider 声明 `agentPreset=true`、不继承父上下文且宿主有同名健康预设时走原生 `native`，否则受控 `prompt-fallback` 并记录明确原因；`summary`/doctor/回执/日志透传 `presetMode`、`presetReason`、`strategy`；`HostPresetCache` 5s TTL，缺失/异常安全降级 |
| 会话状态与存储 | **storageDomain 主存 + 文件侧车同步镜像/回退**（ADR-005 回写）：域 `pstack_plus_sessions`（version 1，表 `sessions`）；域不可用或写失败回退文件并告警，双失败 `PSTACK_STATE_IO`；坏记录 backup-and-skip；卸载代次防护与 `Domain.close()` 幂等 |
| 工作流模式 | `systemPrompt.context` 装配当前步骤前同步推进检查点（同轮复用、跨轮清理、压缩允许同轮重注入）；`agent/created` 预加载；`tools.restrict` 工具收拢（`workflow.restrictNativeTools` 默认开，缺失/失败 fail-soft 并如实诊断） |
| 脚本运行器 | 白名单脚本、argv 数组直传（`shell:false`）、环境变量白名单、cwd/输入 realpath 约束、超时/取消/进程树回收、256 KiB 输出上限、并发 2、scratch 清理 |
| 数据接口（双通道） | **Typert Remote 优先（ADR-009）**：`pstackPlus` 服务（`read`/`write` direct 单参数方法），独立令牌桶 80/40、64 KiB body、query 8 键/512 字符、路径规范化、只读写 403、ui 关闭 404、纯 JSON envelope、`PSTACK_INTERNAL` 收敛；**本地回环 HTTP 自动降级** `/api/pstack-plus/*`（回环 + Host/Origin 同源 + `x-pstack-api:1` + 40/20 限流 + 安全头）；应用级错误不回退 |
| 客户端 UI | 四个真实插槽入口：`sidebar.panellist` + `main` 五标签面板（总览 / 角色模型 / 技能目录 / 诊断维护 / 仓库）+ `settings.section` 设置分区 + `conversation.session.header.actions` 会话视图标题栏工作流开关；头部 GitHub 快捷入口与仓库信息页（仓库/作者/版本/MIT/上游 + Releases/Issues/README/CHANGELOG/docs 外链 + 「从 GitHub 安装」命令卡 + 「更新与 GitHub 超时排障」卡片；统一 `noopener noreferrer`，零网络请求）；zh/en 完整双语（各 167 键，used=126）、响应式、深浅色变量、减少动效；Remote 优先 + HTTP 自动回退；Overview 展示预设策略与存储后端 |
| Doctor / 观测 | 系统/运行时检查拆分（`doctor-checks-system` / `doctor-checks-runtime`）：版本、能力、配置、数据目录、`storage.domain`、技能、目录、角色、`presets`（native/prompt-fallback 与原因）、外部工具链、脚本、工具收拢、Web API；结构化脱敏日志、指标与近期错误；`/pstack-doctor repair\|clean` |
| 性能与 E2E 门禁 | `verify:perf` 串联 bundle 基线 + 运行时基线（apply/dispose/泄漏/probe/roles/status/models/预检/技能视图/搜索/内存/空闲 CPU，1.5× 回归容差）+ UI 首屏渲染基线（Overview p95 ≤120ms，`max(base*2.5, base+20)`）；`npm run host:e2e` 默认安全 SKIP，`PSTACK_E2E_LIVE=1` + 模型凭据显式执行（ADR-011） |
| 工程门禁 | ADR-007 边界/分层/禁止 API/循环依赖/行数门禁（源码 400 硬上限、300 预警、单行 200 预警，143 文件 0 error / 17 条 >300 行预警（硬上限 400 全过））；ADR-008 全仓 `fmt` + 类型感知 lint + typecheck（`vp check --deny-warnings`）；ADR-012 仓库/外链安全；ADR-013 GitHub 安装/tarball 契约；ADR-014 会话视图模式开关；ADR-015 GitHub 更新预检与连接韧性；`verify:pack` tarball 条目校验；文档 38 篇一致性、安装范围、上游漂移、客户端构建确定性、i18n、Vitest 离线测试 |

## 快速入口

| 入口 | 说明 |
| --- | --- |
| [GitHub 仓库](https://github.com/xuanyuanchumo/dsh-pstack-plus) | 源码、Issue、分支与 CI 入口 |
| [GitHub Releases](https://github.com/xuanyuanchumo/dsh-pstack-plus/releases) | 版本发布与变更说明 |
| [最新预构建 tarball](https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz) | DSH Desktop/CLI 免构建安装地址（`latest` 指向最新正式版） |
| [GitHub Issues](https://github.com/xuanyuanchumo/dsh-pstack-plus/issues) | 缺陷与需求反馈 |
| [文档中心](docs/README.md) | 唯一文档入口：研究 → 需求 → 模型算法 → 架构设计 → 验证交付 → 决策 |
| [研究：上游 pstack](docs/01-研究/01-上游pstack资产与机制研究.md) | 60 技能 / 22 playbook / 24 原则 / 2 代理 / 脚本与 harness 适配的实盘盘点 |
| [研究：DSH 宿主能力](docs/01-研究/02-DSH宿主能力与兼容性研究.md) | 当前实机 `0.4.0-rc.2`（`spawn` provider / preset 通道 / storageDomain / Typert Remote）与历史 `0.3.0-rc.5` 实证回写 |
| [需求规格](docs/02-需求/05-功能与非功能需求规格.md) | `FR-*` / `NFR-*` 编号、验收口径、优先级 |
| [总体架构](docs/04-架构与设计/11-总体架构与模块边界.md) | 分层、模块边界、单文件行数约束、依赖规则 |
| [实施路线图](docs/05-验证与交付/22-实施路线图与风险登记.md) | 里程碑状态、0.11.0 闭环证据、剩余限制与风险登记 |
| [ADR-009 Remote](docs/06-决策/ADR-009-Typert-Remote优先与HTTP降级.md) | 为什么 Remote 优先、如何自动回退 HTTP、通道守卫如何对齐 |
| [ADR-010 预设边界](docs/06-决策/ADR-010-委派预设原生能力边界与降级收敛.md) | 何时用宿主原生 agentPreset、何时受控回退 prompt 前缀 |
| [ADR-011 性能/E2E](docs/06-决策/ADR-011-L7性能基线与L6真实模型E2E门禁.md) | 计时/内存/泄漏/CPU/渲染基线怎么测、L6 如何门控 |
| [ADR-012 仓库入口](docs/06-决策/ADR-012-仓库链接入口与外部链接安全策略.md) | GitHub 入口/仓库信息页与外部链接安全策略 |
| [ADR-013 GitHub 安装](docs/06-决策/ADR-013-GitHub源码安装与预构建Release资产策略.md) | `prepare` + `allowBuilds` 源码安装与预构建 Release tarball 双路径 |
| [ADR-014 会话视图模式开关](docs/06-决策/ADR-014-工作流模式开关迁移至会话视图标题栏.md) | 为什么从聊天输入区迁到会话视图标题栏，以及标题栏 UX 与 GET/POST 竞态闭环 |
| [ADR-015 GitHub 更新排障](docs/06-决策/ADR-015-DSH-GitHub更新预检超时与连接韧性策略.md) | 宿主预检实测、tarball/超时/SSH 443 三层修复与诊断脚本 |
| [变更日志](CHANGELOG.md) | 0.11.0 与历史版本实现内容、修复与验证记录 |

## 从 GitHub 安装到 DSH Desktop / CLI（v0.7.0+，当前 v0.10.0）

DSH 插件安装由 `dsh plugin --profile <name> add <spec>` 驱动内置 pnpm。DSH Desktop 使用名为 `desktop` 的 profile（可在桌面端插件页按同样来源安装，或直接用下面命令）。

### 方式一：GitHub Release 预构建 tarball（推荐，免构建授权）

```powershell
# 稳定别名：始终指向最新正式版
dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz

# 固定版本（示例 0.10.0）
dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/download/v0.10.0/dsh-pstack-plus-0.10.0.tgz

# 或先下载到本地再安装（可用发布页的 SHA256SUMS 校验）
gh release download v0.10.0 -R xuanyuanchumo/dsh-pstack-plus -p dsh-pstack-plus-0.10.0.tgz
dsh plugin --profile desktop add ./dsh-pstack-plus-0.10.0.tgz

# 安装后重启/重新加载 DSH Desktop
```

tarball 已包含 `dist/`、`skills/dist/`、`dsh-plugin.json`、`cordis.patch.yml`，安装期不运行构建、不访问 npm registry。

### 方式二：GitHub 固定版本源码（需 pnpm 构建授权）

```powershell
dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus#v0.10.0
```

首次安装会被 pnpm 拦截并提示需要在 profile 的 `pnpm-workspace.yaml` 中加入精确键。编辑 `%USERPROFILE%\.dsh\profiles\desktop\pnpm-workspace.yaml`，增加（键名以 pnpm 报错提示的 `name@url#sha` 或包名为准）：

```yaml
allowBuilds:
  dsh-pstack-plus: true
```

然后重跑 `dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus#v0.10.0`。`prepare` 会按 `skills → tsc host → vp build` 自包含构建并校验产物；缺少构建依赖时按提示改用方式一。

> 说明：`github:` 源码安装/更新依赖本机 git 能访问 `github.com`，且 pnpm ≥10 要求显式 `allowBuilds`（精确键，值为布尔 `true`）。宿主在 pnpm 启动前会执行 `git ls-remote` 预检（`githubConnectionTimeoutMs` 默认 5000ms）；遇到超时请按下方「更新与排障」处理。GitHub 安装/更新路径通过 Release tarball URL 在隔离真实宿主验证（`npm run host:github`），`github:` 源码路径通过 `host:smoke --install github:...#v0.10.0 --allow-build <key>` 验证。npm registry 发布仍需 npm 登录凭据，当前未上架。

## 更新与排障（v0.10.0 / ADR-015）

DSH Desktop 更新 `github:` 源码安装时若报：

```text
更新失败: dsh-pstack-plus — dsh: connection to github.com timed out after 20000ms
```

原因不是插件安装逻辑，而是宿主 `@deepseek-ai/dsh-plugin-manager` 在 pnpm 启动前的只读预检 `git -c credential.helper= ls-remote -- https://github.com/xuanyuanchumo/dsh-pstack-plus HEAD` 超时/网络失败（`githubConnectionTimeoutMs` 默认 5000ms，可在 profile `cordis.patch.yml` 的 `id: plugin-manager` → `config` 中调大）。本机实测 `github.com:443` HTTPS 链路会超时/连接重置，而 SSH 443 正常；即使预检偶发通过，pnpm 自身的 Git fetch 也可能因同一链路失败。宿主 HMR 更新会先移除旧版本，若目标安装与回滚安装都失败，profile 可能暂时缺少 `dsh-pstack-plus` 依赖，需要修复后重装。

1. **推荐：改用预构建 Release tarball 更新（URL 源，不触发 Git 预检、无需构建授权）**：

   ```powershell
   dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz
   ```

2. **必须保留 `github:` 源码更新时**：
   - 在 profile 的 `cordis.patch.yml` 中设置 `plugin-manager.config.githubConnectionTimeoutMs: 20000`（或 30000）；
   - 修复 Git 传输（HTTPS 不稳定但 SSH 443 可用时，将本仓库两种 URL 形态重写到 `ssh.github.com:443`；宿主预检与 pnpm 拉取同时生效）：

     ```powershell
     git config --global url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf "https://github.com/xuanyuanchumo/dsh-pstack-plus.git"
     git config --global --add url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf "https://github.com/xuanyuanchumo/dsh-pstack-plus"
     ```

   - 确认 `pnpm-workspace.yaml` 的 `allowBuilds` 是布尔 `true`（把 `set this to true or false` 之类的占位符改掉；或在 DSH Desktop 提示时批准构建）。
3. **只读诊断**（检查超时配置、`allowBuilds` 占位符、URL 重写，并执行宿主等价预检；`--offline` 跳过网络，`--json` 输出机读报告）：

   ```powershell
   npm run host:github-doctor -- --profile desktop
   ```

面板的「仓库」页也提供同样的静态更新与排障指引（零网络请求）。完整实测与决策见 [ADR-015](docs/06-决策/ADR-015-DSH-GitHub更新预检超时与连接韧性策略.md)。

## 安装与验证（开发）

```powershell
# 1. 安装依赖并完整构建（技能编译 → host tsc → Vite/vp 客户端 bundle）
npm install
npm run build

# 2. 全量门禁：静态检查 + 客户端校验 + tarball 契约（verify:pack）+ 三项性能基线 + i18n + vp check（含 fmt）+ 109 项 Vitest
npm run verify

# 3. 生成 / 检查 GitHub Release 资产（版本化 tgz + 稳定别名 + SHA256SUMS）
npm run pack:release

# 4. 宿主探测（--strict 在未找到或低于下界时退出 1）
node scripts/host-probe.mjs --strict

# 5. 隔离真实宿主冒烟（临时 DSH_HOME，不污染用户 profile；失败时保留现场）
npm run host:smoke
# 验证 GitHub 安装路径（默认按 package.json 推导最新 Release URL；可用 PSTACK_GITHUB_SPEC 覆盖本地 tgz 或 git spec）
npm run host:github

# GitHub 更新预检诊断（只读；--offline 跳过网络预检，--json 输出机读报告）
npm run host:github-doctor -- --profile desktop

# 6. L6 真实模型端到端（默认安全 SKIP；需显式开启且环境有模型凭据）
$env:PSTACK_E2E_LIVE = '1'; npm run host:e2e

# 7. 刷新性能基线（修改核心路径/依赖后审阅差异再提交）
npm run perf:update

# 8. 安装到指定 profile（开发目录链接；pnpm 为硬链接快照，重新构建后需 remove 再 add）
dsh plugin --profile <profile> add "file:D:/Projects/TraeProjects/dsh-pstack-plus"
```

## 设计基线（TL;DR）

- **包与命名**：npm 包 `dsh-pstack-plus`，根条目 id `pstack-plus`，工具 `pstack_*`。与社区 `dsh-pstack` 不可同装（ADR-001）。
- **宿主兼容**：只设下界（`>=0.3.0-rc.5`），不设上界；预发布元组显式分支；运行期能力探测 + 逐面降级（ADR-002）；当前真机验证 DSH `0.4.0-rc.2`（历史基线 `0.3.0-rc.5`）。
- **技能**：60 个上游技能 pin 在 `skills/upstream/`，构建期 DSH 适配编译与漂移门禁（ADR-003）。
- **模型与角色**：9 角色默认 `inherit-parent`，实时 LLM 目录校验与宿主策略求交，预算阶梯只调 effort（ADR-004）；预设能力感知 native/prompt-fallback（ADR-010）。
- **状态与存储**：角色配置为版本化 JSON + 锁 + 原子写 + 备份；会话状态 storageDomain 主存 + 文件侧车镜像/回退（ADR-005 回写）。
- **脚本**：白名单 + argv 直传 + 路径越界校验 + 环境白名单 + 超时/输出上限/并发上限 + 进程树回收（ADR-006）。
- **数据通道**：Typert Remote 优先 + 本地回环 HTTP 自动降级（ADR-009）。
- **工程质量**：单文件 400 行硬上限 / 300 预警；分层依赖门禁；统一 `PSTACK_*` 错误码与脱敏日志；bundle + runtime + UI 三项性能基线门禁；`vp check` 全仓 fmt/lint/typecheck（ADR-007、ADR-008、ADR-011）。

## 0.11.0 已知限制

- **宿主 GitHub 预检行为**：`github:` 源码更新的 `git ls-remote` 预检属于宿主 `plugin-manager` 行为，插件无法在运行时绕过；只能通过调大 `githubConnectionTimeoutMs`、修复 Git 传输（代理/TLS/SSH 443 重写）或改用预构建 tarball 更新。
- **npm registry 与发布状态**：最新已发布 GitHub Release 为 [v0.11.0](https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/tag/v0.11.0)（含 `dsh-pstack-plus-0.11.0.tgz`、稳定别名 `dsh-pstack-plus.tgz` 与 `SHA256SUMS`；`latest/download/dsh-pstack-plus.tgz` 302 → v0.11.0 且 200/472,775 bytes）；本机未登录 npm，`npm publish` 仍待配置 npm 凭据后执行（`npm run build && npm publish`），不宣称已上架 npm。
- **`github:` 源码直装验证边界**：本机到 `github.com:443` 的 git HTTPS 连接不稳定；`github:` 源码路径的 `prepare` + `allowBuilds` 机制已在 v0.9.0 经隔离真实宿主 `host:smoke --install github:...#v0.9.0 --allow-build <精确键>` 验证 **PASS（63.3s）**（依赖本机 git SSH 443 重写），GitHub 侧保留 Release tarball URL 验证（`npm run host:github`，v0.9.0 PASS 20.3s）；v0.10.0 的隔离真机与 Release 证据见 §0.3.1；v0.11.0 的沙箱与真机证据（本机 DSH 0.4.0-rc.2，`host:smoke` PASS 13,818ms，本地 tgz 安装 PASS 10,431ms，Release URL 安装 PASS 45,049ms）见 [`docs/05-验证与交付/22-实施路线图与风险登记.md`](docs/05-验证与交付/22-实施路线图与风险登记.md) §0.4.1；未配置可用 Git 传输的环境应直接使用 tarball。
- **会话视图标题栏插槽**：模式开关只注册 `conversation.session.header.actions`（本机 0.3.0-rc.5 与 0.4.0-rc.2 实装均存在；较新 KB 的 `conversation.session.panel.section` 在 0.3.0-rc.5 bundle 中不存在）；若未来宿主移除该插槽，开关不显示并以 `/pstack-mode`、`/pstack-status` 与总览面板兜底，**不会回退到聊天输入区**。
- **错误恢复边界**：会话视图标题栏内 GET 失败时开关禁用并显示失败态，详细原因在 `title`；需切换会话/重挂载或使用总览面板恢复；POST 失败保留旧状态并可直接点击重试。
- **L6 真实模型 e2e**：脚本与门控已闭环（`scripts/e2e-live.mjs`、`tests/e2e-contract.test.mjs`），本机无模型 provider API key，实际执行结果为 SKIP；配置凭据后以 `PSTACK_E2E_LIVE=1 npm run host:e2e` 验证。
- **只读预设**：`pstack-readonly` 仍为 prompt 级只读约束 + 服务层写类脚本拒绝，不宣称宿主 `sandboxPolicy` 强制隔离。
- **原生预设**：当前真机 0.4.0-rc.2 的 `spawn` provider 声明支持 `agentPreset`，但宿主 `agentPresets` 注册表为空，三个 persona 仍走 `prompt-fallback`（`host-preset-registry-empty`）；历史基线 0.3.0-rc.5 的 `fork` provider 不支持 `agentPreset`；宿主注册同名健康预设且能力满足时自动切换 `native`。
- **工具收拢边界**：只 deny 默认原生工具名 `subagent` 与 `subagent_fork`；宿主缺 `agent.ctx.tools.restrict` 或异常时状态为 `unsupported/failed`，仅提示词引导，不虚报。
- **未接入项**：`ctx.jobs`（C-14）、Config 表单（C-17）、`sandboxPolicy`（C-18）仍未在插件探针中启用，按既有降级方式运行（0.4.0-rc.2 能力快照未新增这些服务位）；dev watcher HMR 依赖宿主重挂载；17 个 >300 行文件处于预警区（均 ≤400 硬上限）。
- **隔离真机冒烟**：覆盖注册/真实 HTTP API/登录/客户端 bundle 与插槽（`conversation.session.header.actions`，且不含 `conversation.input.left`）/storageDomain/Typert Remote 日志与能力/doctor/预设策略/仓库入口/安装命令与元数据；不覆盖真实模型调用与真实浏览器 GUI 渲染走查。

## 上游与致谢

- [pstack](https://github.com/backnotprop/pstack) / [cursor/plugins#pstack](https://github.com/cursor/plugins/tree/main/pstack)，作者 Lauren Tan（poteto），MIT。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 及其官方文档知识库 `dsh-plugin-dev-kb`（快照 2026-12-25 @ `e018ed8`）。
- 社区移植 `l246804/dsh-pstack`（v0.7.0）与 `aa2246740/pstack-dsh`（v0.2.6）提供的工程对照。

## 文档门禁

```powershell
node docs/check-docs.mjs
```

检查：`doc-manifest.json` 与全部文档一一对应、frontmatter 与清单一致、相对链接与锚点可解析、`derivedFrom` 无悬空引用、`FR/NFR/UC` 编号在追溯矩阵中闭合。
