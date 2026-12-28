---
title: 详细设计：DSH 适配与兼容性层
doc_id: design-host-adapter
status: current
version: 0.1.0
updated: 2026-12-28
owner: pstack-plus-architecture
source_of_truth:
  - docs/01-研究/02-DSH宿主能力与兼容性研究.md
  - 宿主实装 app.asar 包清单（0.3.0-rc.5）
derived_from:
  - arch-overview
  - research-host
---

# 详细设计：DSH 适配与兼容性层

> 责任：把“宿主可能的差异”全部关进 `src/host/compat/**` + `src/host/adapters/**`。业务层（`app`/`domain`）只看到端口接口与稳定结果；宿主 0.3.0-rc.5 实机可用，0.4.0-alpha.1 及以后通过能力探测与对象形式事件兼容，**不设上界**（ADR-002）。

## 1. 适配层结构

```
src/host/compat/
├── probe.ts            # 能力探测 C-01..C-18；纯 typeof/存在性读取；≤5ms；结果冻结
├── types.ts            # CapabilityMatrix、HostVersion、各 Port 接口的宿主侧类型（宽松结构）
├── events.ts           # onCompat(ctx, name, fn)：对象形式第三参（{prepend}|省略），返回 disposer
├── ports.ts            # 把 ctx + 能力矩阵组装成 app/ports 定义的对象
├── skills.ts           # 技能注册面（provider/register）+ resourceBase 规范化
├── subagent.ts         # startActivation 选项构造、capabilities 读取、capacityOf、interrupt
├── preset.ts           # agentPresets.register 及本地化降级
├── prompt.ts           # 会话级提示注入端口（多实现按探测选择）
├── storage.ts          # storageDomain 领域句柄 + 文件回退选择
├── remote.ts           # Typert 服务基类与 @Remote 注册差异封装
├── commands.ts         # 用户命令注册
├── tools.ts            # 工具注册 + 输出 helper + restrict 封装
├── jobs.ts             # ctx.jobs 适配（可用时）
├── sandbox.ts          # 只读预设的 sandbox 接口封装（可用时）
└── llm.ts              # 模型目录读取与形状规范化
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
| **C-02** | 工具收拢 | `typeof ctx.tools?.restrict === 'function'` | 模式开启时不收拢原生 subagent，仅诊断标注 `unrestricted` | FR-MODE-04 |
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
| **C-13** | 客户端插槽 | 客户端能力：`ctx.slots`（`plugins.detail.actions`、`conversation.input.left`） | 逐插槽探测：缺详情动作 → 仅输入区/命令；缺输入区 → 仅详情页；全缺 → 仅 host 面 | FR-UI-01/02/03 |
| **C-14** | 后台任务 | `ctx.jobs` 具备创建/查询/取消 | 缺失 → 内部 job 表（内存 + 有界日志），长任务仍可后台但不跨宿主重启 | FR-SCRIPT-04 |
| **C-15** | 会话事件 | `ctx.on('agent/pre-step')` 可用；另探测压缩/会话恢复事件（M0 定名） | 缺压缩事件 → 周期只在会话恢复时重置并告警；缺 pre-step → 检查点只在显式 `pstack_status` 时推进（降级） | FR-MODE-03 |
| **C-16** | 快捷键与本地化 | 客户端 `ctx.shortcuts`、`ctx.locale` | 缺快捷键 → 仅按钮；缺 locale → 用宿主语言默认文案（内置 zh/en 兜底） | FR-UI-04 |
| **C-17** | 配置表单投影 | `ctx.settings` + Config `.volatile()` 可用 | 缺失 → 配置只从插件 JSON/UI 读取，宿主设置页无本项目表单 | FR-UI-02 |
| **C-18** | 只读沙箱策略 | `ctx.sandboxPolicy` 的只读设置接口（M0 定签名） | 缺失 → `pstack-readonly` 仍禁用写类工具（若宿主工具限制可用），但标注“无沙箱强约束” | FR-DELEGATE-03 |

**必需 vs 可选**：仅 C-01 为硬必需；其余全部有降级路径。任何探测异常都被 `try/catch` 吞掉并记 `{available:false, reason}`，绝不在 `apply` 抛错。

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

## 6. 客户端桥接边界（`host/compat/remote.ts` + `client/`）

- host 侧：`TypertRemoteService` 子类（`src/host/remote/service.ts`）暴露 `pstackPlus` 命名空间方法（见 10 §7）；方法体只做 wire 守卫 + 调 app 服务 + 统一错误转换，不写业务逻辑。
- client 侧：`src/client/index.tsx` 的 `apply(ctx)` 做 4 件事：`ctx.remote.$mount(pstackClientRemote)`、`ctx.locale.register(...)`、`ctx.slots.inject(...)` 注册组件、可选 `ctx.shortcuts` 注册。全部返回 disposer 或交给 `ctx.effect`。
- **无 client 能力**（C-12/C-13 缺失）：host 侧仍完整工作；工具/命令/手动编辑 JSON 是降级操作面。
- 客户端不读取全局 `window` 状态、不操作宿主 DOM、不引入外部 CSS 文件；样式由 `meta.stylesheets` 以字符串注入，全部类名/变量前缀 `psp-`。

## 7. 错误与降级路径汇总

| 宿主故障 | 适配层行为 | 用户可见结果 |
| --- | --- | --- |
| `tools.register` 缺失 | 根插件启动失败并记录 | 诊断输出 `PSTACK_HOST_UNSUPPORTED`（宿主版本与缺失面） |
| `startActivation` 抛策略/容量错 | 映射到稳定码；不重试策略错误 | 对应 `PSTACK_MODEL_POLICY_DENIED` / `PSTACK_DELEGATE_CAPACITY` + 建议 |
| `storageDomain` 打不开（版本/后端） | `StoragePort=null` → 文件回退 | 诊断显示 `storage: file-fallback` |
| Remote 注册抛错 | 禁用远程服务，注册命令/工具兜底 | UI 不可用但 `/pstack-*` 与工具仍可用 |
| 客户端插槽名缺失 | 跳过该插槽，记录诊断 | 页面/选择器按可用性显示 |
| 事件名不存在 | 退化到可用的会话事件或显式状态命令 | 检查点提醒可能延迟到下次查询，诊断明确标注 |

## 8. 测试与验收映射

- 契约测试（TC-HOST-01）：18 项能力逐项缺失/存在组合（至少单缺 + 全缺 + 全有）驱动装配，断言只影响对应功能、无异常泄漏。
- 版本范围（TC-HOST-02）：`check-install.mjs` 验证 `engines.dsh` 与未来稳定版；M0 记录 `0.4.0-alpha.1` 形状差异夹具。
- 真机（TC-NFR-COMPAT-01）：`host:smoke.mjs` 安装到临时 profile/真实桌面 profile（只读验证），断言单挂载层、无重复注册、工具调用可用、Remote 可读。
- 探针脚本（M0 交付）：`scripts/host-probe.mjs`（导出宿主面 JSON）与 `scripts/host-smoke.mjs`（真机断言）；输出脱敏后写入测试产物供后续回归对比。