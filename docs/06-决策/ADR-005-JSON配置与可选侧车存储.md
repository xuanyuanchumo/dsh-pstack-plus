---
title: ADR-005 JSON 配置与可选侧车存储
doc_id: adr-005
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/03-模型与算法/10-数据结构与存储模型.md
  - docs/04-架构与设计/19-详细设计-生命周期热更新与错误恢复.md
derived_from:
  - model-data
  - design-lifecycle
---

# ADR-005：JSON 配置与可选侧车存储

- **状态**：已采纳（R1 设计基线）
- **日期**：2026-12-28

## 背景

1. 角色/模型配置需要在无 UI 时也可手改、可备份、可跨版本迁移，且用户与上游社区都熟悉 JSON。
2. 会话状态（模式开/关、注入版本、步内提醒计数、压缩次数）需要与 DSH 会话生命周期绑定；宿主提供 `storageDomain`（存储域）但 0.3.0-rc.5 的可用行为待 M0 实测，且 `dsh-plugin-git-dev-kb` 建议优先使用但要有降级。
3. 写配置/写状态必须避免半写、并发覆盖与损坏丢失（用户明确要求健壮性与完整生命周期）。

## 决策

1. **模型/角色配置为 JSON 文件**：`$DSH_HOME/pstack-plus/models.json`（`schemaVersion: 2`，可读 v1 并迁移），目录 `roles` + `panel` 适配层；不允许注释/尾逗号（严格 JSON），校验失败返回结构化问题对象（`path/message/line/col` 可定位到行）。
2. **读写协议**：跨进程/实例单写锁（短 TTL、陈旧锁抢占、禁止按年龄强抢活跃锁）；写前读原件并校验 revision（规范化内容 sha256）；`tmp` + `fsync` + 原子 `rename`；写前备份保留 3 份（`backups/`）；损坏文件移入 `corrupt/` 并自动恢复最近有效备份，UI/状态显式提示“已从备份恢复”。
3. **读取层缓存**：`RoleService` 缓存解析结果，以文件 mtime+size 作失效信号（不轮询、不写盘）；外部手改后下次读取生效。
4. **会话侧车双存储**：`SessionSidecar` 优先使用宿主 `ctx.storageDomain` 的域存储（若 M0 验证可用）；不可用时回退到 `$DSH_HOME/pstack-plus/sessions/<sessionId>.json`（id 做路径安全校验）。两种后端实现同一 `SidecarStore` 端口；加载失败/损坏视为无状态默认值并记录一次诊断，**绝不因为侧车损坏阻断会话**。
5. **数据不混用**：不读取、不写入社区包路径（`$DSH_HOME/pstack/`、`pstack-dsh.json`），也不把用户配置放进 npm 包/插件目录（卸载重装不丢配置）。
6. 配置变更通过 `settings/change` + 内部事件总线通知；客户端 UI 通过 Remote 读取/预览/保存（保存带 `expectedRevision` 做 CAS，冲突返回 `PSTACK_CFG_CONFLICT` 且保留用户草稿）。

## 备选方案

| 方案 | 缺点 | 未采纳 |
| --- | --- | --- |
| 只存入 `ctx.storageDomain`（无文件） | 用户无法手改/备份；storageDomain 0.3 行为不确定；不可观测 | ✅ 未采纳（作为优先后端保留） |
| 只用文件不接 storageDomain | 无法利用宿主会话隔离/清理；可能与宿主会话生命周期不一致 | ✅ 未采纳（文件为回退） |
| JSON5/TOML 配置 | 引入额外解析依赖、与上游/社区 JSON 口径不一致 | ✅ 未采纳 |
| 每次写直接覆盖 | 崩溃/并发会丢配置或写半截，无法恢复 | ✅ 未采纳 |

## 影响

- 正面：配置可手改、可备份、可迁移、可在设置页查看校验错误；崩溃可恢复；会话侧车失效不影响主流程；双后端屏蔽宿主存储 API 差异。
- 负面：需要实现锁/备份/恢复（有故障注入测试保障）；文件回退路径需要用户理解 `$DSH_HOME/pstack-plus/sessions/` 的清理策略（卸载保留，按容量/TTL 清理）。
- 相关需求：FR-MODEL-03/05、FR-MODE-01/05、FR-HOST-05/06、NFR-REL-01；测试：TC-MODEL-03、TC-MODE-05、TC-NFR-REL-01。
- 未决（历史）：`storageDomain` 的 API 名称与读写签名；是否支持按会话自动清理。
- **0.5.0 落地回写**：`src/host/storage/session-domain.ts` 接入 `ctx.storageDomain`：域 `pstack_plus_sessions`（version 1，表 `sessions`，KV API `get/put/delete/update/entries/keys/size`，`Domain.close()` 幂等，坏记录 backup-and-skip）。`WorkflowStore` 采用**域主存 + 文件侧车同步镜像/回退**：域可用时主存写入并镜像文件，域缺失或写失败回退文件并计数告警（`summary.storage.backend=file-fallback`，doctor `storage.domain` 告警），双失败收敛 `PSTACK_STATE_IO`；`attachSessionDomain/detachSessionDomain/dispose` 幂等且校验代次，防止热卸载/重开竞态。宿主 0.3.0-rc.5 隔离冒烟确认 `storageDomain` 后端就绪。