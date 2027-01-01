---
title: 详细设计：DSH 适配与兼容性层
doc_id: design-host-adapter
status: current
version: 0.11.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/01-研究/02-DSH宿主能力与兼容性研究.md
  - 宿主实装 app.asar 包清单（0.3.0-rc.5）
derived_from:
  - arch-overview
  - research-host
---

# 详细设计：DSH 适配与兼容性层

> 责任：把“宿主可能的差异”全部关进 `src/host/**` 适配模块。业务层（`app`/`domain`）只看到端口接口与稳定结果；当前真机基线 DSH `0.4.0-rc.2`（历史基线 `0.3.0-rc.5`）实机可用，后续版本通过能力探测与对象形式事件兼容，**不设上界**（ADR-002）。
>
> **0.5.0 实现状态（与原始基线的主要偏差）**：① `src/host/compat/probe.ts` 负责版本/能力/外部工具探测，宿主调用按服务拆分到 `src/host/adapters/*`、`tools/*`、`commands/*`、`skills/provider.ts`、`workflow/{reminder-hook,tool-restriction}.ts`、`api/{guard,mount}.ts`、`remote-service.ts`、`storage/session-domain.ts`，组合根拆至 `host/assembly.ts`；② 客户端数据通道 **Typert Remote 优先**（`ctx.reflect.provide`/`ctx.provide` 注册 `pstackPlus` 服务，客户端手工严格 codec 贡献挂载），本地回环 HTTP `/api/pstack-plus` 保留为自动降级与浏览器兜底（ADR-009）；③ 会话状态 **storageDomain 主存 + 文件侧车同步镜像/回退**（域 `pstack_plus_sessions`，`WorkflowStore.attachSessionDomain/detachSessionDomain`）；④ 探测输出 14 项基础服务布尔（含 `storageDomain`、`typertGateway`）+ 动态 `personaPrompts`/`typertRemote`；C-02 启用，C-09 已启用（storageDomain），C-14（jobs）/C-17（Config 表单）/C-18（sandboxPolicy）仍未启用；⑤ 委派预设采用能力感知策略 `preset-policy.ts` + 5s 缓存 `preset-cache.ts`（native 优先，否则受控 prompt 前缀并给出原因，ADR-010）；⑥ `apply` 委托 `assembleHostRuntime` 同步装配，异步初始化在 `ready` Promise 中；⑦ Vite/Vitest/Vite+ 工具链与 `vp check` 全仓 fmt 门禁（ADR-008），产物仍遵循 `window.__ModuleLoader__.load` + `meta.stylesheets` 契约。

## 1. 适配层结构

```
src/host/compat/
├── probe.ts                 # 宿主版本（含 Electron asar 回退）、13 项服务能力（含 toolsRestrict）与外部工具探测；失败安全
├── adapters/types.ts        # 宿主服务宽松结构类型（HostToolService/WebServer/Skills/Subagent/SystemPrompt/Llm 等）
├── adapters/{clock,node-files,process,prompt,llm,subagent}.ts  # 端口实现
├── index.ts                 # Cordis apply：装配服务、事件/提示/工具/命令/技能/Web API 挂载与 disposer
├── effect.ts / exec-utils.ts # ctx.effect 统一 disposer 与容错服务读取
├── api/guard.ts / api/mount.ts # 本地回环 HTTP API 安全守卫与 webServer 挂载
├── tools/*.ts               # 7 个工具壳（delegate/roles/script/shared/index）
├── commands/index.ts        # 4 个斜杠命令
├── skills/provider.ts       # 60 技能 provider 与资源读取
└── workflow/reminder-hook.ts # pre-step、session/event 与 systemPrompt.context 适配
```

**硬规则**：
1. 除 `compat/**` 与 `adapters/**` 外，`src/**` 不得出现 `from "@deepseek-ai/..."` 的运行时 import（`import type` 仅限用于纯类型标注且需在评审白名单内；优先零导入，用结构类型）。
2. 不在模块顶层执行任何宿主服务调用；所有调用发生在 `apply(ctx)` 之后或首次使用时。
3. 不静态导入任何在 `0.4.0-alpha.1` 被移除的辅助函数（如 `subagent-parent-options`）；只使用 `ctx.*` 服务对象上的方法，并先探测。
4. 任何兼容分支都必须可被伪造的 `CapabilityMatrix` 触发测试（见 20 §2.4）。

## 2. 能力探测矩阵（C-01..C-18）

探测时机：`apply` 同步阶段一次（只读属性/方法存在性，不调用、不发起 IO）；`doctor` 可重探并把差异写入诊断。探测结果 `CapabilityMatrix` 冻结后只读。

| ID | 能力 | 宿主面（探测表达式示意） | 缺失/降级行为 | 关联需求 |
| --- | --- | --- | --- | --- |
| **C-01** | 工具注册 | `typeof ctx.tools?.register === 'function'` | **必需**；缺失则根插件 fail-fast（`PSTACK_HOST_UNSUPPORTED`，不下发半残功能） | FR-HOST-01 |
| **C-02** | 工具收拢 | 根 `typeof ctx.tools?.restrict === 'function'` → `toolsRestrict`；真正作用域能力需 `agent.ctx.tools.restrict` | 模式开启时对已跟踪 agent 调用 `restrict({deny:['subagent','subagent_fork']})`；作用域缺失记 `unsupported`、调用抛错记 `failed`，均 fail-soft 并在 doctor/summary 如实报告 | FR-MODE-04 |
| **C-03** | 技能注册面 | `typeof ctx.skills?.registerProvider === 'function'` 或 `register` | 无 provider 时用 register 逐个注册（60 次）；两者皆无 → 技能不可用，rest 功能仍工作 | FR-SKILL-01/02 |
| **C-04** | 子代理启动 | `typeof ctx.subagents?.startActivation === 'function'` | 无 → `pstack_subagent`/`pstack_interrupt` 返回 `PSTACK_HOST_CAPABILITY_MISSING`，其余功能正常 | FR-DELEGATE-01/02 |
| **C-05** | 子代理询问/控制 | `capacityOf` / `namesOf` / `resolveName` / `interrupt` 各自探测 | `capacityOf` 缺失 → 不做容量预检（依赖宿主 start 拒绝）；`interrupt` 缺失 → 仅超时无法中断（报可读错误） | FR-DELEGATE-04/05 |
| **C-06** | 宿主模型策略 | `ctx.subagentModelSelection?.allowedRoutes` | 缺失 → 视为宿主无限制（记录 `policy:unavailable`）；存在但抛错 → 降级为 `inherit-parent` 并把显式配置标为不可验证（不绕过） | FR-MODEL-05 |
| **C-07** | 代理预设 | `typeof ctx.agentPresets?.register === 'function'` | 缺失 → `poteto-agent`/`comment-sicko`/`pstack-readonly` 走 general + persona 报头并标 `degraded` | FR-DELEGATE-03 |
| **C-08** | 系统提示段 | `typeof ctx.systemPrompt?.section === 'function'` | 与 C-15b 二选一；皆缺 → 模式仍可开关但提示注入不可用，诊断告警 | FR-MODE-02 |
| **C-09** | 领域存储 | `ctx.storageDomain?.open` / `ctx.storage` | 缺失或打开失败 → 会话侧车切文件回退（整体切换，不混写） | FR-MODE-05、ADR-005 |
| **C-10** | 用户命令 | `typeof ctx.commands?.register === 'function'` | 缺失 → `/pstack-*` 不可用；UI 与工具仍可用 | FR-MODE-05、FR-SCRIPT-05 |
| **C-11** | 模型目录 | `ctx.llm` 列 provider/model 的方法存在（M0 定名），或 `ctx.modelController?.catalog` | 全缺 → 目录不可用：显式路由报 `PSTACK_CATALOG_UNAVAILABLE`；未配置角色仍走继承 | FR-MODEL-01 |
| **C-12** | Remote 服务 | 宿主 typert 注册基类 + `@Remote` 可用 | 缺失 → 设置页不可用，保留命令/工具/手动编辑 JSON 路径；诊断标注 | FR-UI-01/02 |
| **C-13** | 客户端插槽 | 客户端能力：`ctx.slots`（真实 `settings.section`、`conversation.session.header.actions`、`sidebar.panellist`、`main`；ADR-014） | 逐插槽 `slots.inject` 注册并随 owner 声明/折叠自动挂载/清理；缺 `settings.section` → 仅侧边栏主面板；缺会话视图标题栏插槽 → 开关不显示，用 `/pstack-mode`、`/pstack-status` 与总览面板兜底（不回退输入区）；全缺 → 仅 host 面 | FR-UI-01/02/03 |
| **C-14** | 后台任务 | `ctx.jobs` 具备创建/查询/取消 | 缺失 → 内部 job 表（内存 + 有界日志），长任务仍可后台但不跨宿主重启 | FR-SCRIPT-04 |
| **C-15** | 会话事件 | `ctx.on('agent/pre-step')` 可用；另探测压缩/会话恢复事件（M0 定名） | 缺压缩事件 → 周期只在会话恢复时重置并告警；缺 pre-step → 检查点只在显式 `pstack_status` 时推进（降级） | FR-MODE-03 |
| **C-16** | 快捷键与本地化 | 客户端 `ctx.shortcuts`、`ctx.locale` | 缺快捷键 → 仅按钮；缺 locale → 用宿主语言默认文案（内置 zh/en 兜底） | FR-UI-04 |
| **C-17** | 配置表单投影 | `ctx.settings` + Config `.volatile()` 可用 | 缺失 → 配置只从插件 JSON/UI 读取，宿主设置页无本项目表单 | FR-UI-02 |
| **C-18** | 只读沙箱策略 | `ctx.sandboxPolicy` 的只读设置接口（M0 定签名） | 缺失 → `pstack-readonly` 仍禁用写类工具（若宿主工具限制可用），但标注“无沙箱强约束” | FR-DELEGATE-03 |

**必需 vs 可选**：仅 C-01 为硬必需；其余全部有降级路径。任何探测异常都被 `try/catch` 吞掉并记 `{available:false, reason}`，绝不在 `apply` 抛错。

**0.5.0 实测探测范围**：`src/host/compat/probe.ts` 静态输出 `tools / toolsRestrict / commands / skills / systemPrompt / llm / subagents / forkProvider / spawnProvider / subagentProvider / agentPresets / storageDomain / typertGateway / webServer` 共 14 项，ready 后动态追加 `personaPrompts`、Remote 注册成功后追加 `typertRemote`（最多 16 项）；版本探测支持 `ctx.hostVersion` / 环境变量 / Electron `app.asar`（raw 解析失败时回退虚拟路径 `readFileSync(asar/package.json)`）/ CLI `@deepseek-ai/dsh` 包版本。C-02 已启用，C-09（`storageDomain`）已启用由 `storage/session-domain.ts` 接入；C-14（`ctx.jobs`）、C-17（Config 表单）、C-18（`sandboxPolicy`）仍未启用，对应功能按实际降级方式运行。**0.4.0-rc.2 真机复验（2027-01-01）**：16 项能力含 `spawnProvider` 与 `forkProvider`，适配器优先选 `spawn`；`spawn` provider 支持 `agentPreset` 且 `inheritsParentContext=false`，但宿主 `agentPresets` 注册表为空（`hostPresets=[]`），故仍降级为 `prompt-fallback`（`host-preset-registry-empty`）。**0.8.0 客户端插槽（C-13）更新（ADR-014）**：本机 0.3.0-rc.5 与 0.4.0-rc.2 实装均确认 `conversation.session.header.actions`（`list`、`session` scope、owner props 占位）存在；`conversation.session.panel.section` 在较新 KB 出现但 0.3.0-rc.5 实装不存在，因此模式开关落在 `conversation.session.header.actions`（id `pstack-mode`, order 30），并移除 `conversation.input.left`；`slots.inject` 在 owner 缺失时等待且不影响 host 面。

**M0 探针输出**：`scripts/host-probe.mjs`（开发期）在真实宿主 profile 启动后调用 `pstack_status(verbose)` 或独立探针插件，导出：宿主版本、C-01..C-18 结果、`subagent.startActivation`/`agentOptions` 类型形状、事件名清单、`slots` 名称可用性、`remote` 注册签名。结论回写本节与 02 研究文档的“待 M0”清单。

## 3. 端口接口（`src/app/ports.ts` 定义，`host/compat/ports.ts` 实现）

| 端口 | 方法（语义） | 宿主/系统实现 | 测试替身 |
| --- | --- | --- | --- |
| `ClockPort` | `now()`, `setTimeout(fn, ms) → dispose`, `random()` | `Date.now`/`setTimeout`/`crypto.randomUUID` | 手动时钟 |
| `FsPort` | `readBounded(path, max)`, `stat(path)`, `writeAtomic(path, bytes)`, `rename`, `unlink`, `list(dir)`, `realpath`, `mkdirp`, `fsyncDir` | Node `fs/promises` | 内存 FS（可注入故障） |
| `LockPort` | `acquire(path, {timeoutMs}) → release`, `inspect(path)` | `open('wx')` + 重试/陈旧回收 | 内存锁（可模拟占用/过期） |
| `SpawnPort` | `spawn({argv, cwd, env, timeoutMs, signal}) → {stdout, stderr, exitCode, truncated, killTree()}` | `child_process.spawn`（`shell:false`）+ 进程树回收 | 脚本化子进程桩 |
| `SessionPort` | `cwd(sessionId)`, `sessionExists(id)` | 宿主会话服务/上下文（M0 定） | 内存会话表 |
| `StoragePort` | `openDomain(name, schema) → {get, put, update, delete, close}` 或 `null` | `ctx.storageDomain`（不可用返回 null） | 内存 KV |
| `LlmPort` | `listCatalog(signal) → ModelCatalogSnapshot` | `host/compat/llm.ts` | 固定目录/超时桩 |
| `PolicyPort` | `allowedRoutes()`, `defaultRoute()`，缺失返回 `{available:false}` | `ctx.subagentModelSelection` | 可配置策略桩 |
| `SkillsPort` | `registerProvider/register`, `emitChange()` | `host/compat/skills.ts` | 记录型假注册表 |
| `ToolsPort` | `register(def)`, `restrict(options)` | `host/compat/tools.ts` | 记录型假注册表 |
| `PresetPort` | `register(preset)` | `host/compat/preset.ts` | 记录型 |
| `PromptPort` | `contribute(sessionId, sectionId, text) → dispose`（按探测选择实现） | `host/compat/prompt.ts` | 记录型 |
| `CommandPort` | `register(command)` | `host/compat/commands.ts` | 记录型 |
| `JobsPort` | `start(job)`, `cancel(id)`, `list()` | `ctx.jobs` 或内部表 | 手动调度器 |
| `SubagentPort` | `capabilities()`, `start(opts)`, `capacityOf(parent)`, `namesOf(parent)`, `interrupt(target, authority)`, `onResult(cb)` | `host/compat/subagent.ts` | 假子代理（立即/延迟/失败） |
| `ObservabilityPort` | 见 18 文档 | 文件/环缓冲 | 捕获型 |

## 4. 子代理适配（0.3 / 0.4 差异封装）

```
spawn(input):
  1. caps = matrix C-04/C-05/C-06/C-07
  2. parentRoute = readParentRoute(ctx)   # 若宿主提供 parent.model.current() 则用之；否则由调用上下文传入
  3. route = resolveRole(...)             # domain 纯函数（注入 catalog/policy/parent）
  4. if route.denied → 抛结构化结果（PSTACK_MODEL_POLICY_DENIED）
  5. options = buildStartOptions({preset, name, prompt, agentOptions?, maxDepth, ...})
       - agentOptions 仅在 provider.capabilities 声明支持时传；字段名按 M0 双版本对照表
       - inherit 结果不传 model 字段（或传宿主 defaultRoute 的显式路由，二者按能力选择）
       - depth 用显式 maxDepth 参数（若支持），否则由宿主 auto 深度
  6. activation = ctx.subagents.startActivation({provider:'spawn', ...options})
  7. 返回 receipt；后续完成/失败由宿主通知与 onResult 回调驱动
```

**事件兼容**：`events.ts` 的 `onCompat(ctx, name, fn, {prepend})` 固定为 `ctx.on(name, fn, prepend ? { prepend: true } : undefined)`；禁止传布尔第三参（0.4 移除）。卸载时调用返回的 disposer；批量订阅统一进 `ctx.effect`。

**能力裁剪夹具**：测试通过构造 `CapabilityMatrix`（18 位掩码 + 版本）驱动同一套装配逻辑，验证每个缺失面只影响对应功能（TC-HOST-01）。

## 5. 会话级提示注入端口（`PromptPort`）的策略

宿主存在多种可能的按会话提示机制（具体形状 M0 确认），适配层按以下优先级选择**一种**并记录到诊断：

1. **A：会话作用域系统提示贡献** —— 若 `systemPrompt.section` 支持按会话/作用域动态文本或提供会话级注册面。
2. **B：prompt presentation / systemUpdates 增量** —— 若 pre-step/prompt 装配事件允许返回系统增量。
3. **C：pre-step 注入回调** —— 若事件仅提供消息追加能力，则追加一条**显式标注为系统提示**的提醒（不伪装成用户消息）；宿主拒绝时降级为 D（无注入 + 诊断）。

无任何机制 → 模式开关仍持久化，但 `pstack_status` 标 `promptInjection: unsupported`。注入文本恒 ≤ 1200 字符（09 §9），注册/注销都经 disposer；压缩后是否退役由宿主提示重建语义决定（M0 验证），适配层在每次 pre-step 都按当前状态决定是否重新要求注入，不依赖一次性副作用。

**0.2.0 实际实现**：采用宿主 `systemPrompt.context({name:'pstack-plus:workflow', order:850, interpolate:false, required:true, text})` 同步贡献，`text(context)` 读取会话 id 后调用 `WorkflowService.renderContext(sid)`；`agent/pre-step` 先执行下游 `next()` 决策，再按 `payload.agent` 推导 sessionId/turn/step 与最近一次成功压缩后的 usage（`session.snapshotEvents()`/`ownEvents()` + `requestContext().contextWindow`）推进检查点；`session/event` 的 `compaction/end`（无 error）调用 `onCompact(sid)` 重置周期。提示段注册经 `ctx.effect` 托管。

## 6. 客户端桥接边界（`host/api/*` + `client/`）

- **host 侧**：`src/host/api/mount.ts` 通过宿主 `webServer.register({ kind: 'prefix', path: '/api/pstack-plus', auth: 'anonymous', handler })` 挂载本地路由（经 `ctx.effect` 托管），`guard.ts` 依次校验：回环对端地址 → Host 头仅允许 `localhost`/`127.x`/`::1`（防 DNS rebinding）→ `Sec-Fetch-Site` 仅 `same-origin|none`、`Origin` 必须同源或 `dsh-app://app` → 仅允许 GET/POST/PUT → 低于宿主下界时拒绝一切非 GET（403 `PSTACK_HOST_UNSUPPORTED`）→ 令牌桶限流（capacity 40，refill 20/s，429 + Retry-After）→ 写请求要求 `Content-Type: application/json` 与 `x-pstack-api: 1` 自定义头 → 请求体 ≤ 64 KiB（超限 413 + Connection: close）→ 转发 `PstackApi.handle`。所有响应附 `nosniff`、`no-referrer`、`X-Frame-Options: DENY`、`CORP: same-origin`、`CSP default-src 'none'; frame-ancestors 'none'`、`Cache-Control: no-store` 与统一错误信封。
- **client 侧**：`src/client/index.tsx` 的 `apply(ctx)` 注入 `slots` 服务，注册 `sidebar.panellist`（入口图标）与 `main`（`PanelApp` 四标签面板），每个注册返回的 disposer 收集到统一清理函数；面板通过 `src/client/api.ts` 相对当前页面路径调用 `/api/pstack-plus/*`（写请求携带 `x-pstack-api: 1` 与 JSON 头），不读取/保存 token，不直接访问宿主内部对象。
- **无 client/webServer 能力**：host 侧仍完整工作；工具、4 个 `/pstack-*` 命令与手动编辑 JSON 是降级操作面；`mountWebApi` 返回空 disposer 并记录诊断。
- 客户端不读取全局 `window` 状态、不操作宿主 DOM、不引入外部 CSS 文件；样式由构建脚本以字符串注入宿主 ModuleLoader 的 stylesheet 元数据，全部类名/变量前缀 `psp-`。


| 宿主故障 | 适配层行为 | 用户可见结果 |
| --- | --- | --- |
| `tools.register` 缺失 | 根插件启动失败并记录 | 诊断输出 `PSTACK_HOST_UNSUPPORTED`（宿主版本与缺失面） |
| `startActivation` 抛策略/容量错 | 映射到稳定码；不重试策略错误 | 对应 `PSTACK_MODEL_POLICY_DENIED` / `PSTACK_DELEGATE_CAPACITY` + 建议 |
| `storageDomain` 打不开（版本/后端） | 域句柄为 null/失败 → 文件侧车回退与镜像（不混写损坏状态） | 诊断 `storage.domain` 状态与 `summary.storage.backend` |
| Web API 挂载失败/无 `webServer` | 记录 `web.mount_failed`，不注册路由 | 面板数据接口不可用（404），`/pstack-*` 与工具仍可用 |
| 宿主版本低于下界 | 不拒绝加载，进入只读模式 | 面板与 doctor 可读，写 API 返回 403 并提示升级 |
| 客户端插槽名缺失 | 跳过该插槽，记录诊断 | 页面/选择器按可用性显示 |
| 事件名不存在 | 退化到可用的会话事件或显式状态命令 | 检查点提醒可能延迟到下次查询，诊断明确标注 |

## 8. 测试与验收映射

- 契约测试（TC-HOST-01）：18 项能力逐项缺失/存在组合（至少单缺 + 全缺 + 全有）驱动装配，断言只影响对应功能、无异常泄漏。
- 版本范围（TC-HOST-02）：`check-install.mjs` 验证 `engines.dsh` 与未来稳定版；M0 记录 `0.4.0-alpha.1` 形状差异夹具。
- 真机（TC-NFR-COMPAT-01）：`host:smoke.mjs` 安装到临时 profile/真实桌面 profile（只读验证），断言单挂载层、无重复注册、工具注册 7 项、技能 60 项、真实 `/api/pstack-plus/*` 与同源守卫、宿主登录后客户端 bundle 可加载、日志无初始化失败（当前不含真实模型工具调用，见 20 §2.6）。
- 探针脚本（M0 交付）：`scripts/host-probe.mjs`（导出宿主面 JSON）与 `scripts/host-smoke.mjs`（真机断言）；输出脱敏后写入测试产物供后续回归对比。