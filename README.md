# dsh-pstack-plus

把 [backnotprop/pstack](https://github.com/backnotprop/pstack)（cursor/plugins 的独立镜像，pstack `0.15.51`，镜像提交 `8b6f0a1`）原生插件化到 **DeepSeek Harness（DSH）** 的下一代实现。`plus` 的含义不是堆功能，而是把社区移植中尚未闭环的环节一次做完整：技能适配编译、角色路由、子代理编排、会话工作流状态、脚本运行器与 doctor、可解释配置 UI、统一错误与日志、无宿主上界兼容、完整生命周期与热更新。

> **当前阶段：v0.4.0 已实现落地。** 开发工具链统一为 **TypeScript + React 18 + Vite（Rolldown）+ Vitest + Vite+**；沙箱测试（78 项，含 jsdom/React Testing Library 组件交互测试）、静态与类型感知检查（106 文件 0 error / 0 warning，`vp check --deny-warnings` 全绿）、客户端 bundle（55,519 bytes，code 36,406 + CSS 17,720，gzip 15,596，已建 `tests/baselines/bundle-size.json` 基线门禁）、i18n（zh/en 各 69 键）以及隔离真实宿主（DSH `0.3.0-rc.5`）冒烟均已通过。实现基线与设计文档的偏差、尚未闭环项见 [`docs/05-验证与交付/22-实施路线图与风险登记.md`](docs/05-验证与交付/22-实施路线图与风险登记.md) 与各设计文档的「0.4.0 实现状态」说明。

## 已实现能力（v0.4.0）

| 面 | 内容 |
| --- | --- |
| 宿主适配 | Cordis 单挂载层；`engines.dsh` 仅设下界 `>=0.3.0-rc.5` 不设上界；启动探测宿主版本（含 Electron `app.asar` 虚拟路径回退）与 13 项服务能力（新增 `toolsRestrict`）；按面 fail-soft 降级；低于下界进入只读模式 |
| 工具（7） | `pstack_setup`、`pstack_roles`、`pstack_models`、`pstack_subagent`、`pstack_interrupt`、`pstack_script`、`pstack_status` |
| 命令（4） | `/pstack-mode`、`/pstack-doctor`、`/pstack-status`、`/pstack-roles` |
| 技能 | 60 个上游技能（22 playbook、2 代理 persona）经构建期 DSH 适配编译与漂移门禁；仅 `setup-pstack` 可被模型自动调用，其余 59 个 manual-only |
| 角色路由 | 9 个规范角色，支持显式 / `auto` / `inherit-parent` 与面板多席；预算偏移 `large 0 / medium -1 / small -2`，effort 阶梯 `low < medium < high < xhigh`，强制与宿主模型策略求交 |
| 配置存储 | `$DSH_HOME/pstack-plus/models.json`：schema 校验、v1→v2 迁移、文件锁、CAS revision、原子写、3 代备份、损坏隔离与 repair |
| 委派编排 | 容量/深度准入、超时与取消、无孤儿记录台账、仅祖先权限中断、提示级预设（`poteto-agent` / `comment-sicko` / `pstack-readonly` 及 `poteto-mode` 技能前缀） |
| 工作流模式 | 文件侧车（`WorkflowStore`：`$DSH_HOME/pstack-plus/sessions/`，内存缓存 + 串行队列 + 原子写 + 损坏隔离）；`systemPrompt.context` 在装配当前步骤前同步推进检查点（同轮复用、跨轮清理、压缩允许同轮重注入）；`agent/created` 预加载；`tools.restrict` 工具收拢原生 `subagent`/`subagent_fork`（`workflow.restrictNativeTools` 默认开，按 agent 生命周期释放，缺失/失败 fail-soft 并如实诊断）；`session/event` 监听压缩 |
| 脚本运行器 | 白名单脚本、argv 数组直传（`shell:false`）、环境变量白名单、cwd/输入 realpath 约束、超时/取消/进程树回收、256 KiB 输出上限、并发 2、scratch 清理 |
| 客户端 UI | 四个真实插槽：`sidebar.panellist` 入口 + `main` 主面板四标签（总览 / 角色模型 / 技能目录 / 诊断维护）+ `settings.section` 设置分区（带关闭按钮）+ `conversation.input.left` 工作流模式芯片（busy/disabled/aria/错误提示/请求取消）；zh/en i18n（各 69 键）、响应式、深浅色变量、减少动效；Vite 库构建产物约 55.5 KB（code 36.4 KB + CSS 17.7 KB，gzip 15.6 KB）；独立技能选择由宿主原生 `/` 菜单与 `/name` 调用替代 |
| 数据接口 | 经宿主 `webServer` 挂载本地 `/api/pstack-plus/*`：仅回环 + Host 白名单 + Origin/Sec-Fetch-Site 同源校验 + 写请求 `x-pstack-api: 1` 与 JSON 内容类型 + 令牌桶限流 + 64 KiB 请求体上限 + 安全响应头；低于宿主下界时拒绝写请求 |
| Doctor / 观测 | 能力、版本、配置、目录、技能、脚本依赖、工具收拢（`workflow.toolRestriction`）与清理检查；结构化脱敏日志、指标与近期错误；`/pstack-doctor repair|clean` |
| 工程门禁 | ADR-007/008 边界/分层/禁止 API/循环依赖/行数门禁（源码 400 硬上限、300 预警、单行 200 预警）；文档一致性、安装范围、上游漂移、Vite 客户端构建确定性、`verify:perf` bundle 基线（gzip/CSS 预算 + 15% 回归）、i18n、Vite+ type-aware 检查（`vp check --deny-warnings`）、Vitest 离线测试 |
| 开发工具链 | TypeScript 5.x（宿主 `tsc` + 客户端 `tsc --noEmit`）、React 18（classic JSX，宿主注入 external）、Vite 8（Vite+ 内置 Rolldown 核心）+ `@vitejs/plugin-react`、Vitest 5.1.2（`vite-plus/test` + jsdom + Testing Library）、Vite+ 1.12（`vp build` / `vp test` / `vp check`）；详见 ADR-008 |

## 快速入口

| 入口 | 说明 |
| --- | --- |
| [文档中心](docs/README.md) | 唯一文档入口：研究 → 需求 → 模型算法 → 架构设计 → 验证交付 → 决策 |
| [研究：上游 pstack](docs/01-研究/01-上游pstack资产与机制研究.md) | 60 技能 / 22 playbook / 24 原则 / 2 代理 / 脚本与 harness 适配的实盘盘点 |
| [研究：DSH 宿主能力](docs/01-研究/02-DSH宿主能力与兼容性研究.md) | 实机 `0.3.0-rc.5` 与文档快照 `0.4.0-alpha.1` 的能力/破坏性变更矩阵 |
| [研究：社区对标](docs/01-研究/03-社区移植对标与差距分析.md) | 与 `l246804/dsh-pstack`、`aa2246740/pstack-dsh` 等移植的逐项差距 |
| [需求规格](docs/02-需求/05-功能与非功能需求规格.md) | `FR-*` / `NFR-*` 编号、验收口径、优先级 |
| [总体架构](docs/04-架构与设计/11-总体架构与模块边界.md) | 分层、模块边界、单文件行数约束、依赖规则 |
| [实施路线图](docs/05-验证与交付/22-实施路线图与风险登记.md) | 里程碑状态、实现偏差、未闭环项与风险登记 |
| [变更日志](CHANGELOG.md) | 0.4.0 与历史版本实现内容、修复与验证记录 |
| [ADR-008 工具链](docs/06-决策/ADR-008-前端构建与测试工具链-Vite-Vitest-VitePlus.md) | 为什么切到 TypeScript / React / Vite / Vitest / Vite+ 以及如何保持宿主 ModuleLoader 契约 |

## 安装与验证

```powershell
# 1. 安装依赖并完整构建（技能编译 → host tsc → Vite/vp 客户端 bundle）
npm install
npm run build

# 2. 全量门禁：静态检查 + 客户端校验 + 性能基线 + i18n + Vite+ 检查 + 78 项 Vitest 测试
npm run verify

# 3. 宿主探测（--strict 在未找到或低于下界时退出 1）
node scripts/host-probe.mjs --strict

# 4. 隔离真实宿主冒烟（临时 DSH_HOME，不污染用户 profile；失败时保留现场）
npm run host:smoke

# 5. 安装到指定 profile（pnpm 为硬链接快照，重新构建后需 remove 再 add）
dsh plugin --profile <profile> add "file:D:/Projects/TraeProjects/dsh-pstack-plus"
```

## 设计基线（TL;DR）

- **包与命名**：npm 包 `dsh-pstack-plus`，根条目 id `pstack-plus`，工具 `pstack_*`。与社区 `dsh-pstack` 技能名/工具名重叠，**不可同装**（ADR-001）。
- **宿主兼容**：只设下界（`>=0.3.0-rc.5`），不设上界；预发布元组用显式 `||` 分支；运行期能力探测 + 逐面降级（ADR-002）。
- **技能**：60 个上游技能原样 pin 在 `skills/upstream/`，构建期做 DSH 适配编译与漂移门禁（ADR-003）。
- **模型**：不复刻 Cursor slug；9 个角色，默认 `inherit-parent`，由实时 LLM 目录校验；预算阶梯只调 effort 且夹在 `low..xhigh`；严格遵守宿主子代理模型策略（ADR-004）。
- **状态与存储**：角色/全局设置与工作流侧车均为 `$DSH_HOME/pstack-plus/` 下版本化 JSON + 文件锁 + 原子写 + 备份轮转（ADR-005；宿主 `storageDomain` 尚未接入）。
- **脚本**：白名单脚本目录 + argv 数组直传（无 shell）+ 路径越界校验 + 环境白名单 + 超时/输出上限/并发上限 + 进程树回收（ADR-006）。
- **工程质量**：手写源码单文件硬上限 400 行（预警 300）、单行 200 行预警；分层依赖门禁；统一 `PSTACK_*` 错误码与脱敏日志；客户端 bundle gzip ≤ 120 KB、CSS ≤ 25 KB，相对基线增长 ≤ 15%（ADR-007、ADR-008）。

## 0.4.0 已知限制

- **仍保留的偏差**：工作流状态为文件侧车（未接宿主 `storageDomain`）；客户端数据经本地回环 HTTP API 而非 Typert Remote；预设为提示级 prompt 前缀（`pstack-readonly` 不宣称强制只读隔离）；原生沙箱收拢未接入。
- **工具收拢边界**：只 deny 默认原生工具名 `subagent` 与 `subagent_fork`；若宿主把 `dsh-tool-subagent` 的 `toolName` 改成其他名字，需扩展 `NATIVE_DELEGATE_TOOL_NAMES`。宿主缺少 `agent.ctx.tools.restrict` 或调用异常时状态为 `unsupported/failed`，仅提示词引导，不虚报已收拢。
- **隔离真机冒烟不含真实模型调用**：临时 profile 无模型凭据，已验证注册、真实 HTTP API、登录、客户端组合 bundle 含 4 个插槽、日志、doctor（含 `workflow.toolRestriction`）/skills/roles/catalog/settings 响应；带模型的端到端工具调用（L6）、真实 GUI 渲染走查仍待环境执行。
- **性能专项部分闭环**：bundle raw/gzip/CSS 大小与 15% 回归基线已由 `verify:perf` 确定性门禁覆盖；apply/工具 p95、内存/空闲 CPU 等计时类 L7 指标尚未建自动基线脚本（见 18/20 号文档）。

## 上游与致谢

- [pstack](https://github.com/backnotprop/pstack) / [cursor/plugins#pstack](https://github.com/cursor/plugins/tree/main/pstack)，作者 Lauren Tan（poteto），MIT。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 及其官方文档知识库 `dsh-plugin-dev-kb`（快照 2026-12-25 @ `e018ed8`）。
- 社区移植 `l246804/dsh-pstack`（v0.7.0）与 `aa2246740/pstack-dsh`（v0.2.6）提供的工程对照。

## 文档门禁

```powershell
node docs/check-docs.mjs
```

检查：`doc-manifest.json` 与全部文档一一对应、frontmatter 与清单一致、相对链接与锚点可解析、`derivedFrom` 无悬空引用、`FR/NFR/UC` 编号在追溯矩阵中闭合。