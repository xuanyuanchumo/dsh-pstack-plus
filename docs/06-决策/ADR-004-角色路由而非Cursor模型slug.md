---
title: ADR-004 角色路由而非 Cursor 模型 slug
doc_id: adr-004
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/01-研究/01-上游pstack资产与机制研究.md
  - docs/01-研究/02-DSH宿主能力与兼容性研究.md
  - docs/03-模型与算法/09-数学模型与算法设计.md
derived_from:
  - research-upstream
  - research-host
  - model-algo
---

# ADR-004：角色路由而非 Cursor 模型 slug

- **状态**：已采纳（R1 设计基线）
- **日期**：2026-12-28

## 背景

上游 pstack 通过 Cursor 的配置 `~/.cursor/pstack-models.json` 为多种“模型角色”（如 worker 面板、审查者、快速模型）选择具体模型 slug（`claude-opus-*`、`gemini-*` 等），并在技能正文里直接引用。DSH 宿主没有 Cursor 的模型 slug 目录，而是通过 `agentPreset`（代理预设）、`subagentModelSelection`（路由约束）与 provider 模型目录表达模型；并且**模型选择权在宿主**，插件不应绕过宿主的允许路由。

## 决策

1. 用**抽象角色**取代 Cursor slug：`pstack_roles` 暴露 9 个角色（含 `default`、`default_low`/`default_high`/`default_xhigh` 阶梯、`worker_panel`、`cross_judge`、`plan_reviewer`、`bash_exec` 等，最终清单以 09/14 文档为准），每个角色解析为 `modelRef` 或 `inherit-parent`。
2. **默认全部 `inherit-parent`**：不向宿主传递显式模型，沿用父会话模型；只有用户显式配置或技能/调用方显式指定时才传模型引用。
3. **解析期预算变换**：低/中/高/极高四个档位（`low<medium<high<xhigh`）只在解析时把所引用模型映射到同族相邻档位（偏移 `0/-1/-2`，受目录能力限制），**不写回配置**（非破坏性）；找不到相邻档位时回落到原引用并记录 `budget` 调整信息；角色声明 `inherit-parent` 时忽略预算。
4. **严格遵守宿主路由约束**：解析入口通过 `ctx.subagentModelSelection.allowedRoutes()` 校验；目录瞬态失败时若调用方未显式指定参数可回落 `inherit-parent` 一次并记录 `degraded`，而**策略拒绝（不在允许路由/策略不可用）永远硬失败**，返回 `PSTACK_MODEL_POLICY_DENIED`/`PSTACK_ROLE_MODEL_NOT_ALLOWED` 等错误码，不降级不绕过。
5. 技能编译把 slug/配置路径替换为“用 `pstack_subagent(role=...)`、由用户配置/宿主路由决定模型”的语义（ADR-003 规则），不再暴露 slug 名。
6. 委派尊重宿主参数：`resolveChildAgentOptions`/`parent.model.current` 等只在能力存在时读取，统一经适配层；`pstack_subagent` 的 `agentType`/`options` 传参以 M0 实测的 0.3.0-rc.5 形状为准并兼容 0.4 形状。
7. 交叉审判避免同模型自审：按模型 `vendor` 比较（未知 vendor 视为同 vendor 以保守跳过），同 vendor 或无候选时跳过并记录 `skipped` 原因；别名映射不视为不同 vendor。

## 备选方案

| 方案 | 缺点 | 未采纳 |
| --- | --- | --- |
| 直接把角色映射到宿主模型 ID 字符串并随包发一份“模型目录假设” | 不同用户 provider 提供的模型不同，硬编码必错；升级宿主/换模型即崩 | ✅ 未采纳 |
| 绕过 `subagentModelSelection` 直接传 model | 违反宿主安全/路由策略，可能导致选到未允许模型或被宿主静默忽略；不可预期 | ✅ 严禁（安全红线） |
| 用 Cursor slug 名称做角色名（兼容旧文档） | 语义暴露错误（模型会尝试填 slug），且宿主没有同名模型 | ✅ 未采纳 |
| 预算变换写回配置（把“低档”落成具体降级模型） | 破坏用户配置、不可逆、不同会话目录变化导致配置失真 | ✅ 未采纳 |

## 影响

- 正面：零硬编码模型；默认零额外成本（继承父模型）；预算按需生效且可预览；与宿主的模型路由/权限体系一致；宿主升级/更换 provider 无感。
- 负面：用户在未配置任何角色时看到的是全 `inherit-parent`；如需异构面板需主动在设置页选择模型；部分上游“op 模型/快速模型”体验依赖用户先配置。
- 相关需求：FR-MODEL-02..07、FR-DELEGATE-01..06、NFR-SEC-01；测试：TC-MODEL-01..07、TC-DELEGATE-01..06。