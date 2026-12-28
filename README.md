# dsh-pstack-plus

把 [backnotprop/pstack](https://github.com/backnotprop/pstack)（cursor/plugins 的独立镜像，pstack `0.15.51`，镜像提交 `8b6f0a1`）原生插件化到 **DeepSeek Harness（DSH）** 的下一代实现。`plus` 的含义不是堆功能，而是把社区移植中尚未闭环的环节一次做完整：技能适配编译、角色路由、子代理编排、会话工作流状态、脚本运行器与 doctor、可解释配置 UI、统一错误与日志、无宿主上界兼容、完整生命周期与热更新。

> **当前阶段：v0.2.0 已实现落地。** 沙箱测试（63 项）、静态门禁、客户端 bundle 检查、i18n 检查与隔离真实宿主（DSH `0.3.0-rc.5`）冒烟均已通过。实现基线与设计文档的偏差、尚未闭环项见 [`docs/05-验证与交付/22-实施路线图与风险登记.md`](docs/05-验证与交付/22-实施路线图与风险登记.md) 与各设计文档的「0.2.0 实现状态」说明。

## 已实现能力（v0.2.0）

| 面 | 内容 |
| --- | --- |
| 宿主适配 | Cordis 单挂载层；`engines.dsh` 仅设下界 `>=0.3.0-rc.5` 不设上界；启动探测宿主版本（含 Electron `app.asar` 虚拟路径回退）与 12 项服务能力；按面 fail-soft 降级；低于下界进入只读模式 |
| 工具（7） | `pstack_setup`、`pstack_roles`、`pstack_models`、`pstack_subagent`、`pstack_interrupt`、`pstack_script`、`pstack_status` |
| 命令（4） | `/pstack-mode`、`/pstack-doctor`、`/pstack-status`、`/pstack-roles` |
| 技能 | 60 个上游技能（22 playbook、2 代理 persona）经构建期 DSH 适配编译与漂移门禁；仅 `setup-pstack` 可被模型自动调用，其余 59 个 manual-only |
| 角色路由 | 9 个规范角色，支持显式 / `auto` / `inherit-parent` 与面板多席；预算偏移 `large 0 / medium -1 / small -2`，effort 阶梯 `low < medium < high < xhigh`，强制与宿主模型策略求交 |
| 配置存储 | `$DSH_HOME/pstack-plus/models.json`：schema 校验、v1→v2 迁移、文件锁、CAS revision、原子写、3 代备份、损坏隔离与 repair |
| 委派编排 | 容量/深度准入、超时与取消、无孤儿记录台账、仅祖先权限中断、提示级预设（`poteto-agent` / `comment-sicko` / `pstack-readonly` 及 `poteto-mode` 技能前缀） |
| 工作流模式 | 文件侧车（`$DSH_HOME/pstack-plus/sessions/`）检查点状态机；经 `systemPrompt.context` 注入 runtime-context；`agent/pre-step` 推进；`session/event` 监听压缩重置 |
| 脚本运行器 | 白名单脚本、argv 数组直传（`shell:false`）、环境变量白名单、cwd/输入 realpath 约束、超时/取消/进程树回收、256 KiB 输出上限、并发 2、scratch 清理 |
| 客户端 UI | 侧边栏入口 + 主面板四标签（总览 / 角色模型 / 技能目录 / 诊断维护）；zh/en i18n、响应式、深浅色变量、减少动效；bundle 约 51 KB（code 35 KB + CSS 14.6 KB） |
| 数据接口 | 经宿主 `webServer` 挂载本地 `/api/pstack-plus/*`：仅回环 + Host 白名单 + Origin/Sec-Fetch-Site 同源校验 + 写请求 `x-pstack-api: 1` 与 JSON 内容类型 + 令牌桶限流 + 64 KiB 请求体上限 + 安全响应头；低于宿主下界时拒绝写请求 |
| Doctor / 观测 | 能力、版本、配置、目录、技能、脚本依赖与清理检查；结构化脱敏日志、指标与近期错误；`/pstack-doctor repair|clean` |
| 工程门禁 | ADR-007 边界/分层/禁止 API/循环依赖/行数门禁（源码 400 硬上限、300 预警、单行 200 预警）；文档一致性、安装范围、上游漂移、客户端构建、i18n、离线测试 |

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
| [变更日志](CHANGELOG.md) | 0.2.0 实现内容与修复记录 |

## 安装与验证

```powershell
# 1. 安装依赖并完整构建（技能编译 → host tsc → 客户端 bundle）
npm install
npm run build

# 2. 全量门禁：静态检查 + 客户端校验 + i18n + 63 项离线测试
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
- **工程质量**：手写源码单文件硬上限 400 行（预警 300）、单行 200 行预警；分层依赖门禁；统一 `PSTACK_*` 错误码与脱敏日志；客户端 bundle ≤ 120 KB（ADR-007）。

## 0.2.0 已知限制

- **原生工具收拢未接入**（FR-MODE-04 / C-02）：工作流模式通过提示词引导走 `pstack_subagent`，未调用宿主 `tools.restrict`，也不虚报已限制。
- **客户端仅注册两个插槽**：`sidebar.panellist` + `main`（与社区参考实现一致）；插件详情操作按钮（`plugins.detail.actions`）与输入区技能选择器/模式开关（`conversation.input.left`、FR-UI-01/03）尚未接入，技能选择与模式切换可通过面板与 `/pstack-*` 命令完成。
- **预设为提示级**：`poteto-agent` / `comment-sicko` / `pstack-readonly` 通过受控 prompt 前缀注入，不使用宿主原生 `agentPresets.register` 或 `sandboxPolicy`；只读约束为提示级，不宣称强制隔离。
- **隔离真机冒烟不含真实模型调用**：临时 profile 无模型凭据，已验证注册、真实 HTTP API、登录与客户端 bundle、日志、doctor/skills/roles/catalog/settings 响应；带模型的端到端工具调用（L6）需在配置了 provider 的环境执行。

## 上游与致谢

- [pstack](https://github.com/backnotprop/pstack) / [cursor/plugins#pstack](https://github.com/cursor/plugins/tree/main/pstack)，作者 Lauren Tan（poteto），MIT。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 及其官方文档知识库 `dsh-plugin-dev-kb`（快照 2026-12-25 @ `e018ed8`）。
- 社区移植 `l246804/dsh-pstack`（v0.7.0）与 `aa2246740/pstack-dsh`（v0.2.6）提供的工程对照。

## 文档门禁

```powershell
node docs/check-docs.mjs
```

检查：`doc-manifest.json` 与全部文档一一对应、frontmatter 与清单一致、相对链接与锚点可解析、`derivedFrom` 无悬空引用、`FR/NFR/UC` 编号在追溯矩阵中闭合。