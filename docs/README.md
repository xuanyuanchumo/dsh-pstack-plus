---
title: 文档中心
doc_id: docs-index
status: current
version: 0.9.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/doc-manifest.json
derived_from: []
---

# 文档中心（dsh-pstack-plus）

本目录是 `dsh-pstack-plus` 的**唯一文档入口**。组织方式沿用「研究 → 需求 → 模型算法 → 架构设计 → 验证交付 → 决策」的单链结构，一条链走完，不设第二套说法。

当前版本：**v0.9.0（DSH GitHub 更新预检超时与连接韧性版：闭环 DSH Desktop 更新 `github:` 源码插件时报 `dsh: connection to github.com timed out after 20000ms` 的问题——实证宿主 `@deepseek-ai/dsh-plugin-manager` 在 pnpm 前执行 `git ls-remote` 预检且默认上限 5000ms，定位本机为 `github.com:443` HTTPS 链路抖动而非单纯超时不足；在仓库信息页新增「更新与 GitHub 超时排障」卡片与预构建 tarball 更新命令、`githubConnectionTimeoutMs` 配置片段、SSH 443 `url.insteadOf` 重写与诊断命令；新增只读诊断脚本 `scripts/github-update-doctor.mjs`（`npm run host:github-doctor`）检测超时配置/`allowBuilds` 非布尔占位符/URL 重写并执行宿主等价预检；ADR-015；Vitest 27 文件 / 109 项；文档 38 篇；bundle 83,248 bytes / gzip 23,713（code 59,504 + CSS 21,562）；i18n zh/en 各 167 键；GitHub Release v0.9.0 与隔离真实宿主安装证据见 [22 路线图](05-验证与交付/22-实施路线图与风险登记.md) §0.2；npm registry 因无登录凭据仍未上架）**。研究期标注的“待 M0 探针”已由实装探测与 `scripts/host-smoke.mjs` 复核；实现与设计基线的偏差、仍未闭环项统一登记在 [22 路线图](05-验证与交付/22-实施路线图与风险登记.md) §0，并以各设计文档的「0.9.0 实现状态」说明为准。

## 1. 文档地图

| 阶段 | 文档 | 文档 ID | 回答的问题 |
| --- | --- | --- | --- |
| 研究 | [01 上游 pstack 资产与机制研究](01-研究/01-上游pstack资产与机制研究.md) | `research-upstream` | 上游到底是什么、有多少东西、哪些和 Cursor 强耦合 |
| 研究 | [02 DSH 宿主能力与兼容性研究](01-研究/02-DSH宿主能力与兼容性研究.md) | `research-host` | 宿主给了什么 API、装的是什么版本、哪些会破坏 |
| 研究 | [03 社区移植对标与差距分析](01-研究/03-社区移植对标与差距分析.md) | `research-community` | 别人做到哪一步、缺口在哪、plus 补什么 |
| 需求 | [04 用户场景与业务需求](02-需求/04-用户场景与业务需求.md) | `req-usecases` | 谁用、在什么场景用、成功是什么样 |
| 需求 | [05 功能与非功能需求规格](02-需求/05-功能与非功能需求规格.md) | `req-spec` | `FR-*` / `NFR-*` 编号与验收口径 |
| 需求 | [06 边界、约束与非目标](02-需求/06-边界约束与非目标.md) | `req-scope` | 不做什么、硬约束、合规与许可 |
| 需求 | [07 需求追溯矩阵](02-需求/07-需求追溯矩阵.md) | `req-trace` | UC ↔ FR ↔ 设计 ↔ 测试是否闭合 |
| 模型 | [08 领域模型与业务闭环](03-模型与算法/08-领域模型与业务闭环.md) | `model-domain` | 业务名词、聚合、状态机、事件、不变量 |
| 模型 | [09 数学模型与算法设计](03-模型与算法/09-数学模型与算法设计.md) | `model-algo` | 路由/预算/选路/并发/锁/漂移的公式与性质 |
| 模型 | [10 数据结构与存储模型](03-模型与算法/10-数据结构与存储模型.md) | `model-data` | 文件格式、schema、版本迁移、备份与恢复 |
| 架构 | [11 总体架构与模块边界](04-架构与设计/11-总体架构与模块边界.md) | `arch-overview` | 怎么分层、模块怎么切、依赖往哪指、行数上限 |
| 设计 | [12 详细设计：DSH 适配与兼容性层](04-架构与设计/12-详细设计-DSH适配与兼容性层.md) | `design-host-adapter` | 能力探测 C-01..C-18 与逐面降级 |
| 设计 | [13 详细设计：技能库与适配编译管线](04-架构与设计/13-详细设计-技能库与适配编译管线.md) | `design-skills` | 60 个技能如何注册、改写、溯源、热失效 |
| 设计 | [14 详细设计：角色路由与委派编排](04-架构与设计/14-详细设计-角色路由与委派编排.md) | `design-roles` | 工具契约、委派时序、预设、模式状态 |
| 设计 | [15 详细设计：脚本运行器与 Doctor](04-架构与设计/15-详细设计-脚本运行器与Doctor.md) | `design-scripts` | watch-pr / statechart 等脚本如何安全运行 |
| 设计 | [16 详细设计：客户端 UI 与交互](04-架构与设计/16-详细设计-客户端UI与交互.md) | `design-ui` | 页面、插槽、组件、响应式、可访问性、i18n |
| 设计 | [17 详细设计：安全威胁模型与隐私](04-架构与设计/17-详细设计-安全威胁模型与隐私.md) | `design-security` | 信任边界、威胁、控制、脱敏、最小权限 |
| 设计 | [18 详细设计：性能预算与日志观测](04-架构与设计/18-详细设计-性能预算与日志观测.md) | `design-perf-obs` | 指标预算、缓存、错误码、日志轮转与指标 |
| 设计 | [19 详细设计：生命周期、热更新与错误恢复](04-架构与设计/19-详细设计-生命周期热更新与错误恢复.md) | `design-lifecycle` | 启动/卸载/HMR/迁移/崩溃恢复/优雅停机 |
| 验证 | [20 测试策略与验收门禁](05-验证与交付/20-测试策略与验收门禁.md) | `test-plan` | 单元/性质/契约/沙箱/真机如何证明，门禁是什么 |
| 交付 | [21 发布兼容与分支规范](05-验证与交付/21-发布兼容与分支规范.md) | `release-guide` | 打包、兼容范围、版本、分支、回滚、许可 |
| 交付 | [22 实施路线图与风险登记](05-验证与交付/22-实施路线图与风险登记.md) | `roadmap` | M0→M5 做什么、退出标准、风险、待讨论问题 |
| 决策 | [ADR-001 包名、工具名与共装策略](06-决策/ADR-001-包名工具名与共装策略.md) | `adr-001` | 为什么是 `pstack_*` + 冲突诊断 |
| 决策 | [ADR-002 无宿主上界与能力探测](06-决策/ADR-002-无宿主上界与能力探测策略.md) | `adr-002` | 为什么不设上界、预发布怎么匹配 |
| 决策 | [ADR-003 技能构建期适配编译](06-决策/ADR-003-技能构建期适配编译.md) | `adr-003` | 为什么不运行时改写、不改上游原文 |
| 决策 | [ADR-004 角色路由而不是 Cursor slug](06-决策/ADR-004-角色路由而非Cursor模型slug.md) | `adr-004` | 为什么默认继承父模型 |
| 决策 | [ADR-005 JSON 配置 + 可选侧车](06-决策/ADR-005-JSON配置与可选侧车存储.md) | `adr-005` | 为什么不强依赖 SQLite / 宿主存储 |
| 决策 | [ADR-006 白名单脚本运行器](06-决策/ADR-006-白名单脚本运行器与无PATH策略.md) | `adr-006` | 为什么不直接让模型跑脚本 |
| 决策 | [ADR-007 单文件行数与分层门禁](06-决策/ADR-007-单文件行数边界与分层门禁.md) | `adr-007` | 400/300 行红线怎么落地 |
| 决策 | [ADR-008 前端构建与测试工具链](06-决策/ADR-008-前端构建与测试工具链-Vite-Vitest-VitePlus.md) | `adr-008-toolchain` | 为什么用 TS/React/Vite/Vitest/Vite+，如何保持宿主流式加载契约 |
| 决策 | [ADR-009 Typert Remote 优先与 HTTP 降级](06-决策/ADR-009-Typert-Remote优先与HTTP降级.md) | `adr-009` | 为什么 Remote 优先、何时自动回退 HTTP、通道守卫如何对齐 |
| 决策 | [ADR-010 委派预设原生能力边界与降级收敛](06-决策/ADR-010-委派预设原生能力边界与降级收敛.md) | `adr-010` | 何时用宿主原生 agentPreset、何时受控回退 prompt 前缀 |
| 决策 | [ADR-011 L7 性能基线与 L6 真实模型 E2E 门禁](06-决策/ADR-011-L7性能基线与L6真实模型E2E门禁.md) | `adr-011` | 计时/内存/泄漏/CPU/渲染基线怎么测、L6 如何门控 |
| 决策 | [ADR-012 仓库链接入口与外部链接安全策略](06-决策/ADR-012-仓库链接入口与外部链接安全策略.md) | `adr-012` | GitHub 入口/仓库页怎么展示、外链如何防 opener 与避免网络/凭据访问 |
| 决策 | [ADR-013 GitHub 源码安装与预构建 Release 资产策略](06-决策/ADR-013-GitHub源码安装与预构建Release资产策略.md) | `adr-013` | DSH Desktop 如何从 GitHub 安装（`prepare` + `allowBuilds` 与预构建 tarball 双路径） |
| 决策 | [ADR-014 工作流模式开关迁移至会话视图标题栏](06-决策/ADR-014-工作流模式开关迁移至会话视图标题栏.md) | `adr-014` | 为什么模式开关从输入区迁到 `conversation.session.header.actions`、标题栏 UX 与 GET/POST 竞态闭环 |
| 决策 | [ADR-015 DSH GitHub 更新预检超时与连接韧性策略](06-决策/ADR-015-DSH-GitHub更新预检超时与连接韧性策略.md) | `adr-015` | 为什么更新 `github:` 源码插件会卡在 GitHub 预检、tarball/超时/SSH 443 三层修复与诊断脚本 |

## 2. 推荐阅读顺序

1. **先看结论**：[README](../README.md) → [22 路线图](05-验证与交付/22-实施路线图与风险登记.md) 的「结论摘要」与「待确认问题」。
2. **理解问题**：研究三篇（01→02→03）。
3. **需求与模型**：04→05→06→07→08→09→10。
4. **架构与实现**：11→12→13→14→15→16→17→18→19。
5. **怎么证明与交付**：20→21→22。
6. **为什么不是另一种做法**：按需查 `06-决策/`。

## 3. 版本口径（单一来源）

| 对象 | 来源 | 当前值 | 约束 |
| --- | --- | --- | --- |
| 插件/文档版本 | 根 `package.json` 与 `doc-manifest.json` | `0.9.0` | 两者版本号与全部文档 frontmatter 强一致 |
| 开发工具链 | `vite.config.ts` / `package.json` devDependencies | TypeScript 5.x、React 18、Vite 8（Vite+ 内置 Rolldown）、Vitest 5.1.2、Vite+ 1.12 | 仅开发期；Node 需 22.18+/24.11+（Vite+ 要求），发布包运行时不依赖 |
| 上游 pstack 基线 | `skills/upstream.lock.json` 与本文档站内常量 | `0.15.51` @ `8b6f0a1` | 同步上游必须同步锁与漂移门禁 |
| 项目仓库 | GitHub `origin` | `https://github.com/xuanyuanchumo/dsh-pstack-plus` | 发布 tag 为 `vX.Y.Z`，与 `package.json` 版本一致 |
| GitHub 安装入口 | Release 预构建 tarball（推荐） | `https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz` | 免构建授权；`host:github` 真机验证（ADR-013） |
| GitHub 源码安装 | `github:xuanyuanchumo/dsh-pstack-plus#vX.Y.Z` | 需 profile `pnpm-workspace.yaml` 的 `allowBuilds` | `prepare` 自包含构建，缺依赖时回退 tarball；更新前宿主执行 `git ls-remote` 预检（默认 5000ms，可配 `githubConnectionTimeoutMs`，ADR-015） |
| GitHub 更新排障 | `scripts/github-update-doctor.mjs` | `npm run host:github-doctor -- --profile desktop` | 只读诊断：超时配置、`allowBuilds` 占位符、URL 重写与宿主等价预检 |
| 宿主验证基线 | 实机 Desktop runtime | `0.3.0-rc.5` | 每次升级宿主前重跑真机冒烟 |
| 宿主文档快照 | `dsh-plugin-dev-kb` | 2026-12-25 @ `e018ed8`（含 `0.4.0-alpha.1` 指南） | 快照领先宿主时以宿主实装包为准 |
| 宿主上界 | — | **无** | 只设下界 + 预发布元组分支 + 运行期能力探测 |

## 4. 治理规则

1. **frontmatter 必填**：`title`、`doc_id`、`status`、`version`、`updated`、`derived_from`；被替代文档必须写 `superseded_by`。
2. **SSOT 优先**：设计文档的 `source_of_truth` 指向代码/锁文件/宿主实装包或官方文档快照，不指向“另一篇文档的口头约定”；冲突时以实装与实验为准并回写文档。
3. **编号稳定**：`FR-*`、`NFR-*`、`UC-*`、`C-*`、`ADR-*`、`PSTACK_*` 一经发布不复用；删除写“废弃”并留痕。
4. **事实与推断分开**：`已验证`（附路径/版本/命令）与 `待验证 / 待 M0 探针` 必须显式标注。
5. **门禁**：任何文档改动都要跑 `node docs/check-docs.mjs`；追溯矩阵缺失即失败。
6. **单篇 ≤ 400 行**：与源码单文件红线一致，超限按领域拆篇而不是压行。