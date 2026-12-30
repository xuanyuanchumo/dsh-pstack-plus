---
title: ADR-009 Typert Remote 数据通道优先与本地 HTTP 降级
doc_id: adr-009
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - src/host/remote-service.ts
  - src/client/remote-transport.ts
  - src/client/api.ts
  - src/host/index.ts
derived_from:
  - arch-overview
  - design-host-adapter
  - design-security
  - design-ui
---

# ADR-009：Typert Remote 数据通道优先与本地 HTTP 降级

- 状态：已采纳（v0.5.0 落地）
- 日期：2026-12-29
- 相关：ADR-002、12 详细设计（DSH 适配层）、16 客户端 UI、17 安全威胁模型、19 生命周期

## 1. 背景

面板此前只通过宿主 `webServer` 挂载的本地回环 HTTP `/api/pstack-plus/*` 获取与写入数据。DSH 0.3.0-rc.5 已提供 Gateway + Typert Remote 原生数据通道（`ctx.reflect.provide` 注册服务、客户端 `ctx.remote.$mount(contribution)` 调用），但不同版本对 Remote 的可用性与形状可能变化；同时本地 HTTP 仍是浏览器场景与无 Gateway 时的稳定兜底。

## 2. 决策

采用 **Remote 优先、HTTP 自动降级** 的双通道：

1. **宿主侧** `installRemoteService(ctx, api, deps)`：
   - 服务键/命名空间 `pstackPlus`，经 `ctx.reflect.provide` 注册（无 `reflect.provide` 时回退 `ctx.provide('pstackPlus', service)`，二者皆不可用返回 `null` 并记录 `remote.unavailable`）。
   - 方法白名单与 `PstackApi` 路由一致；原型标记 `@deepseek-ai/dsh-typert-protocol/remote-methods` 声明 `read`/`write` 两个 `direct` 单参数方法（`async read(input)` / `async write(input)`）。
   - 复用 `/api/pstack-plus` 的全部应用语义，并追加通道级守卫：`ui.enabled=false` → 404；只读降级写请求 → 403 `PSTACK_HOST_UNSUPPORTED`；独立 `TokenBucket(80, 40)` 限流 → 429；body 上限 64 KiB；query 最多 8 键且单值 ≤512 字符；路径规范化拒绝 `?`/`#`/反斜杠/`..` 穿越；技能 slug 严格解码；返回值规范化纯 JSON envelope；未知异常收敛为 `PSTACK_INTERNAL` 不泄露堆栈。
   - 注册成功时 `probe.setCapability('typertRemote', true)` 并记录 `remote.service_registered`；随插件卸载 `dispose()`。
2. **客户端侧** `installRemoteTransport(ctx)`：
   - 手工构造严格 codec 贡献（`package: 'dsh-pstack-plus'`、`read`/`write` 两个 descriptor、单参数 `input`、`source: 'json'`），`ctx.inject(['remote'])` 优先、回退直接读 `ctx.remote`。
   - `$mount(contribution)` 成功后从 `ctx.get('remote.pstackPlus')` 或 `remote.pstackPlus` 取得命名空间方法并注入 `setRemoteInvoker`；卸载清理 invoker 与 unmount disposer。
3. **调用顺序** `src/client/api.ts`：
   - `api()` 先尝试 Remote（带 abort/timeout race）；Remote 返回应用级 envelope 错误直接抛 `ApiCallError`，**不回退**（避免把策略/业务拒绝误判为通道故障）。
   - Gateway 不可用、方法被撤销、传输抛错时返回 `undefined`，自动回退原 HTTP `fetch`；HTTP 路径的安全头/同源头/`x-pstack-api` 契约保持不变。
4. **兼容性**：Remote 注册、能力探测、客户端 transport 均为可选能力，缺失时功能不降级（仅切回 HTTP）；不设置宿主版本上界。

## 3. 后果

- 正面：面板获得宿主原生 RPC（鉴权/主体身份由 Gateway 托管，无需浏览器 cookie），并保留 HTTP 兜底与独立限流；`doctor` 与 `summary` 可观测 `typertRemote` 能力与 `storageBackend`。
- 负面/约束：Remote 与 HTTP 两套路由表需保持同步（`remote-service` 路由白名单与 `PstackApi` 共同源）；新增路由必须同时更新测试（`tests/remote-service.test.mjs`、`tests/client-remote.test.tsx`、`tests/api-mount.test.mjs`）。
- 未覆盖：真机 Gateway 跨 principal 的 remoteAccess 拒绝路径由宿主负责；本插件仅保证 owner 主体与本地请求行为一致，并在真机冒烟中校验服务注册日志与能力位。
