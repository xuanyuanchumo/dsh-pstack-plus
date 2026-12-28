# dsh-pstack-plus

把 [backnotprop/pstack](https://github.com/backnotprop/pstack)（cursor/plugins 的独立镜像，pstack `0.15.51`，镜像提交 `8b6f0a1`）原生插件化到 **DeepSeek Harness（DSH）** 的下一代实现。`plus` 的含义不是堆功能，而是把社区移植中尚未闭环的环节一次做完整：技能适配编译、角色路由、子代理编排、会话工作流状态、脚本运行器与 doctor、可解释配置 UI、统一错误与日志、无宿主上界兼容、完整生命周期与热更新。

> **当前阶段：R1 研究 / 需求 / 设计文档基线（v0.1.0）。** 本仓库目前只有文档集与文档门禁脚本，尚无运行时代码；实现严格按 [`docs/05-验证与交付/22-实施路线图与风险登记.md`](docs/05-验证与交付/22-实施路线图与风险登记.md) 的 M0→M5 里程碑推进，先沙箱、再真机。

## 快速入口

| 入口 | 说明 |
| --- | --- |
| [文档中心](docs/README.md) | 唯一文档入口：研究 → 需求 → 模型算法 → 架构设计 → 验证交付 → 决策 |
| [研究：上游 pstack](docs/01-研究/01-上游pstack资产与机制研究.md) | 60 技能 / 22 playbook / 24 原则 / 2 代理 / 脚本与 harness 适配的实盘盘点 |
| [研究：DSH 宿主能力](docs/01-研究/02-DSH宿主能力与兼容性研究.md) | 实机 `0.3.0-rc.5` 与文档快照 `0.4.0-alpha.1` 的能力/破坏性变更矩阵 |
| [研究：社区对标](docs/01-研究/03-社区移植对标与差距分析.md) | 与 `l246804/dsh-pstack`、`aa2246740/pstack-dsh` 等移植的逐项差距 |
| [需求规格](docs/02-需求/05-功能与非功能需求规格.md) | `FR-*` / `NFR-*` 编号、验收口径、优先级 |
| [总体架构](docs/04-架构与设计/11-总体架构与模块边界.md) | 分层、模块边界、单文件行数约束、依赖规则 |
| [实施路线图](docs/05-验证与交付/22-实施路线图与风险登记.md) | M0 探针 → M5 发布，退出标准与风险登记 |
| [文档门禁](docs/check-docs.mjs) | `node docs/check-docs.mjs`：清单 / frontmatter / 链接 / 追溯一致性检查 |

## 设计基线（TL;DR）

- **包与命名**：npm 包 `dsh-pstack-plus`，根条目 id `pstack-plus`，工具 `pstack_*`（`subagent`/`interrupt`/`models`/`roles`/`setup`/`script`/`status`），预置 `poteto-agent` / `comment-sicko` / `pstack-readonly`。与社区 `dsh-pstack` 技能名/工具名重叠，**不可同装**，安装期做冲突扫描与明确诊断（ADR-001）。
- **宿主兼容**：只设下界（`>=0.3.0-rc.5`），不设上界；预发布元组用显式 `||` 分支；运行期能力探测 + 逐面降级，不静态导入会在 `0.4.0-alpha.1` 被移除的辅助函数（ADR-002）。
- **技能**：60 个上游技能原样 pin 在 `skills/upstream/`，构建期做 DSH 适配编译（Cursor 词汇 → DSH 工具/技能/路径/模型策略），差异集中到可审计的 override 清单并做漂移门禁（ADR-003）。
- **模型**：不复刻 Cursor slug；9 个角色，默认 `inherit-parent`，由实时 LLM 目录校验；预算阶梯只调 effort 且夹在 `low..xhigh`；严格遵守宿主子代理模型策略（ADR-004）。
- **状态与存储**：角色/全局设置用 `$DSH_HOME/pstack-plus/` 下版本化 JSON + 文件锁 + 原子写 + 备份轮转；每会话工作流状态优先用宿主 `storageDomain` 侧车，缺失时回退同目录 `sessions/`（ADR-005）。
- **脚本**：白名单脚本目录 + argv 数组直传（无 shell）+ 路径越界校验 + 环境白名单 + 超时/输出上限/并发上限 + 进程树回收；无 PATH node 时用宿主运行时；doctor 给出依赖矩阵与修复建议（ADR-006）。
- **工程质量**：手写源码单文件硬上限 400 行（预警 300）、生成物精确豁免；分层依赖门禁；统一 `PSTACK_*` 错误码与脱敏日志；客户端 bundle gzip ≤ 120 KB、支持深浅色/键盘/减少动效/中英 i18n（ADR-007）。

## 上游与致谢

- [pstack](https://github.com/backnotprop/pstack) / [cursor/plugins#pstack](https://github.com/cursor/plugins/tree/main/pstack)，作者 Lauren Tan（poteto），MIT。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 及其官方文档知识库 `dsh-plugin-dev-kb`（快照 2026-12-25 @ `e018ed8`）。
- 社区移植 `l246804/dsh-pstack`（v0.7.0）与 `aa2246740/pstack-dsh`（v0.2.6）提供的工程对照。

## 文档门禁

```powershell
node docs/check-docs.mjs
```

检查：`doc-manifest.json` 与全部文档一一对应、frontmatter 与清单一致、相对链接与锚点可解析、`derivedFrom` 无悬空引用、`FR/NFR/UC` 编号在追溯矩阵中闭合。