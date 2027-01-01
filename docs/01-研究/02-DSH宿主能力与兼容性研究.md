---
title: DSH 宿主能力与兼容性研究
doc_id: research-host
status: current
version: 0.11.0
updated: 2027-01-01
owner: pstack-plus-architecture
source_of_truth:
  - D:\DSH\DeepSeek Harness\resources\app.asar（实机包清单，2026-12-28；历史 0.3.0-rc.5）
  - dsh-plugin-dev-kb 快照 2026-12-25 @ e018ed8（version 1.9.2）
  - dsh CLI 0.4.0-rc.2 --version 与 host:smoke 隔离真机证据（2027-01-01）
  - dsh CLI 0.3.0-rc.5 --version（历史基线）
derived_from: []
---

# DSH 宿主能力与兼容性研究

> 事实采集：2026-12-28，Windows 桌面端。已实读 `D:\DSH\DeepSeek Harness\resources\app.asar` 的包清单与版本、`dsh` CLI 版本、`dsh-plugin-dev-kb`（安装在桌面 profile 的 `node_modules`）知识库文档。**KB 快照领先于实机宿主**，凡是 `0.4.0-alpha.1` 才有的行为都明确标注，不能当成当前宿主可用的前提。
>
> **2027-01-01 当前宿主复验**：本机 DSH 已升级至 **0.4.0-rc.2**（PATH 下 `dsh --version`；桌面运行时自带 Node `v24.22.3`，开发 CLI 运行于 Node `v22.23.2`），`host:probe --strict` 兼容、`host:smoke` 隔离真机通过（v0.11.0）。能力快照 16 项：`tools, toolsRestrict, commands, skills, systemPrompt, llm, subagents, forkProvider, spawnProvider, subagentProvider, agentPresets, storageDomain, typertGateway, webServer, typertRemote, personaPrompts`。**关键差异**：0.4.0-rc.2 同时提供 `forkProvider` 与 `spawnProvider`，适配器按 `['spawn','fork','local','in-process']` 优先选到 `spawn`（`providerSupportsPreset=true`、`inheritsParentContext=false`），但宿主 `agentPresets` 注册表为空（`hostPresets=[]`），因此三个 persona 仍走 `prompt-fallback`（`reason=host-preset-registry-empty`）；`storageDomain` 仍健康连接（`domainAttached=true/domainErrors=0`）；`conversation.session.header.actions` 插槽仍存在；`tools.restrict` 仍可 deny `subagent, subagent_fork`。下文 §1–§4 为 0.3.0-rc.5 历史采集，保留作演化对照；当前兼容结论以本段与 §5 回写为准。

## 1. 实机宿主基线（已验证）

| 项 | 实测值 | 证据 |
| --- | --- | --- |
| 桌面端 `@deepseek-ai/dsh-desktop-runtime` | `0.3.0-rc.5` | `app.asar` 内 `dsh/package.json` |
| `dsh` CLI | `0.3.0-rc.5` | `dsh --version` |
| 宿主自带 Node | `v24.22.3` | `runtime/primary-runtime/dependencies/node/bin/node.exe -v` |
| `app.asar` 内 `node_modules` 包数 | 661 | 清单扫描 |
| 已存在且可被插件访问的核心包（0.3.0-rc.5） | `dsh-tools`、`dsh-skill`、`dsh-subagent`、`dsh-agent-preset-registry`、`dsh-agent-preset`、`dsh-client-ui-slots`、`dsh-api-remotes`、`dsh-typert-registry`、`dsh-llm`、`dsh-agent`、`dsh-agent-team`、`dsh-settings`、`dsh-storage-domain`、`dsh-session-projection`、`dsh-client-ui-conversation`、`dsh-client-shortcuts`、`dsh-commands`、`dsh-tool-subagent`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-ui-primitives`、`zod` | `app.asar` 包清单 |
| KB 快照 | 2026-12-25 @ `e018ed8`；站点页面 204 篇、`extra/` 模块 920 篇；含 `v0.4.0-alpha.1` 升级指南 | `kb/meta/source.json` |
| 已安装/可参考的 DSH profile | `~/.dsh/profiles/desktop`（桌面），共享依赖 junction 指向全局 `@deepseek-ai/dsh*` | 目录检查 |

**兼容口径**：plus 的当前验证基线是 `0.4.0-rc.2`（2027-01-01 真机 `host:smoke` 通过），`0.3.0-rc.5` 是历史已验证基线，KB 描述的 `0.4.0-alpha.1` 及后续版本是**前向兼容目标**。任何新宿主能力必须经过能力探测并支持降级；`engines.dsh` 只设下界且不设上界。

## 2. 插件宿主模型（Cordis + Loader）

- 插件是 Cordis 插件：导出 `name`、`inject`（或 `static inject`）与 `apply(ctx, config)`；配置由宿主 schema 校验；资源必须注册进 `ctx.effect` 或 registry 的 disposer，插件 fiber 卸载时自动回收。
- Loader 通过 `cordis.patch.yml` 的 bundle 行组装插件；`dsh-plugin` 包声明 `dsh.bundle`（patch 路径）与 `dsh.client`（浏览器入口）。
- **多挂载层**与**单挂载层**：同一包被多个 profile 树解析时，client entry 组合可能因重复包名失败；plus 采用单挂载层 bundle patch（一行 `insert`），所有能力由根插件 `apply` 内聚挂载，避免多行竞争（FR-HOST-03）。
- 0.4.0-alpha.1 起 Cordis 事件选项改为对象形式（`{ prepend: true }`）；旧版第三参为 truthy 判定，因此传对象在 0.3 上等价于 `prepend`、传 `undefined` 为普通监听 —— **兼容写法是始终传对象或省略，不传布尔值**（ADR-002）。待 M0 实测确认 0.3.0-rc.5 的 `ctx.on` 实现。

## 3. 关键 API 面（按子系统）

### 3.1 技能（`ctx.skills`）

| 能力 | 事实（KB `subsystems/skills.md`） | plus 用法 |
| --- | --- | --- |
| 运行时技能 | `ctx.skills.register(skill)`：`SkillRegistration` 含 `name`、`description`、`whenToUse`、`invocation`、`source`、`content`/`getContent`、`resourceBase`、tags；`userInvocable` 是 `invocation.userInvocable` 的便捷投影 | 备选路径（用于极少数 authored 技能） |
| Provider | `ctx.skills.registerProvider(provider)`：`listCandidates()` 返回 `SkillCandidate[]`，每项含 `source`（`{kind, ...}`）、`rank`、`invocation`、`body`/`getBody`、`whenToUse`、`resourceBase`；`initiator` 为 `'user'` 时仅返回 `userInvocable` 候选；`skills/change` 事件触发重扫 | **主路径**：只暴露元数据给目录扫描，正文懒加载；内置rank 约 400 区间；60 技能零文件监听 |
| 分层与去重 | 作用域为全局/用户/项目；同名技能按作用域近者优先，再按 `rank` 决定胜者 | 不改用户/项目同名技能行为；同名覆盖时在诊断里提示 |
| 调用策略 | `invocation: { userInvocable, modelInvocable }`（字段自带说明：`disable-model-invocation` 对应 `modelInvocable:false`） | 59 个技能 `{userInvocable:true, modelInvocable:false}`；`setup-pstack` 为 `true/true` |
| 资源基址 | `resourceBase` 允许技能正文访问相对 `playbooks/`、`references/`、`scripts/`；解析器拒绝对 `baseDir` 之外的路径穿越 | 指向安装包 `skills/dist/<name>` 的绝对路径；Dsh 文本中的占位符由编译器替换 |
| 变更通知 | provider 数据源变更时 emit `skills/change`，目录缓存失效 | 角色/技能编译产物更新后主动失效；HMR 重挂载自然重扫 |

**待 M0 探针**：`0.3.0-rc.5` 的 `SkillCandidate.rank` 具体区间、`registerProvider` 是否支持 `initiator` 过滤、`resourceBase` 对目录外 `..` 的判定细节、手动调用的 slash 补全来源。

### 3.2 工具（`ctx.tools`）

- `ctx.tools.register(definition)`：`name` 全局唯一（含 MCP 命名空间）；`description` + JSON Schema `parameters`；`output` 使用 `textOutput(schema, render)` 或结构化输出；`execute(args, exec)` 的 `exec` 带 `signal` 与调用上下文。
- 宿主会校验工具返回值与 `output.schema` 一致性（不匹配报 `INVALID_TOOL_OUTPUT`），因此 plus 的所有工具使用统一 `textOutput` helper，错误走可读文本+稳定错误码而不是抛裸异常。
- `isConcurrencySafe` 决定同轮并发调度；只读工具（`pstack_models`、`pstack_roles`、`pstack_status`）返回 `true`，会改状态/派发的工具返回 `false`。
- `host: 'independent'` 使工具声明独立宿主执行；`ctx.tools.restrict(...)` 可在会话内隐藏/限制指定工具（M0 验证 0.3.0-rc.5 是否存在与权限归属；用于模式开启时收拢原生 `subagent` 工具，FR-MODE-04，默认开/可关）。

### 3.3 子代理（`ctx.subagents` / `dsh-tool-subagent`）

| 能力 | 事实 | plus 用法 |
| --- | --- | --- |
| 启动 | `ctx.subagents.startActivation({ provider, label, name?, prompt, parent, signal, delivery, agentPreset?, agentOptions?, maxDepth?, ... })`；`provider: 'spawn'` 走新子会话 | `pstack_subagent` 主路径；启动即返回句柄，结果按宿主通知机制回到父会话 |
| Provider 能力 | `SubagentProvider.capabilities`（`agentPreset`、`agentOptions`、`depthLimit`…）声明支持面 | 启动前读取能力，不支持 `agentOptions` 时降级为继承父路由并告警（不伪造） |
| 路由选项 | 0.3 的 `agentOptions` 形状需在 M0 读取 `dsh-subagent` 类型确认；0.4.0-alpha.1 提供 `parent.model.current()`、`resolveChildAgentOptions`、`resolveChildDepth` 新接口，并移除了旧的 `subagent-parent-options` 导出 | **不静态导入**这些 helper；适配层在 M0 记录两版形状，用 `ctx.subagents` 公开入口传值 |
| 模型策略 | `ctx.subagentModelSelection`：`allowedRoutes()`（`undefined` 表示不限制，数组表示仅允许这些路由）与 `defaultRoute()`；由宿主设置/插件控制用户可选模型范围 | **硬约束**：配置的显式路由不在 `allowedRoutes` 内时返回 `PSTACK_MODEL_POLICY_DENIED`；绝不绕过（FR-MODEL-05） |
| 容量/命名 | `capacityOf(caller)` 返回可再派发容量；`namesOf`/`listDescendants` 查子代理；`resolveName` 支持按名寻址 | 预检容量（`PSTACK_DELEGATE_CAPACITY`）；默认命名 `<role>-<n>`；`pstack_interrupt` 按名/ID 定位 |
| 中断 | `ctx.subagents.interrupt(target, { kind: 'ancestor', agent })`（祖先进程可中断后代；`user` 级为宿主操作） | `pstack_interrupt` 使用 `ancestor` 授权，不伪造 `user` 授权 |
| 预置 | `ctx.agentPresets.register(...)`（0.3 起存在 `dsh-agent-preset-registry`）；0.4.0-alpha.1 的 `dsh-agent-preset` 提供本地化注册入口并带 `locales` | 通过适配层优先 `ctx.agentPresets.register`；不支持时退化为「general + persona 提示注入」，结果标注降级 |

### 3.4 系统提示、会话与持久化

- `ctx.systemPrompt.section({ name, order, text })`：按名称注册/覆盖提示段，返回 disposer；同名最近作用域覆盖；退役（dispose 后）在后续模型步骤生效，压缩后的下一次尝试会重建提示基线。→ poteto 模式段注册为 `pstack:poteto-mode`，关闭时 dispose 并等待退役，不硬改 agent 人格（FR-MODE-02）。
- 会话事件：`agent/pre-step`（每模型步骤前）、会话创建/恢复、压缩事件是模式检查点的挂钩点。**压缩事件的精确名称与可订阅性列为 M0 探针**；不得用轮询循环。
- `ctx.storageDomain`：领域 KV（JSON/SQLite 后端，按 domain 名打开，`put/update/delete` 原子、`domain/changed` 事件、未捕获异常会隔离领域）。→ 优先存 `pstack-plus` 域的 `session:<sessionId>` 记录；不可用时回退 `$DSH_HOME/pstack-plus/sessions/*.json`（ADR-005）。
- `ctx.session` / 会话工作目录：插件必须按**会话工作目录**解析仓库上下文，不能使用桌面进程 cwd（桌面端进程 cwd 是应用安装目录）。
- `ctx.settings`（配置表单）：仅 `.volatile()` 投影字段进入宿主设置表单；带 `role('secret')` 的字段进入脱敏路径。plus 的多数配置在插件自有 JSON 与 UI 面板，仅少量可热改项（`ui.enabled`、`workflow.defaultMode`、`scripts.enabled`）走 `Config` 并 `.volatile()`。

### 3.5 用户命令、Remote 与客户端

- `ctx.commands.register(...)`：注册 `/pstack-mode`、`/pstack-doctor`、`/pstack-roles` 等非模型命令；处理器同步返回文本，无 UI 时是唯一可用入口。命令作用域随 fiber，fiber 卸载自动消失。
- Remote：host 侧 `TypertRemoteService` 子类 + `@Remote` 方法；client 侧 `ctx.remote.$mount(namespace)`；调用自动同源鉴权，读写失败分类为 `settings/conflict` 等结构化错误。**0.4.0-alpha.1 的 `typert` 与 0.3 的注册细节可能不同**，适配层只依赖 `dsh-api-remotes` 公开客户端/服务基类，M0 记录确切口径。
- Client 模块：包 `package.json` 声明 `dsh.client: { platform: 'web' }` + `exports["./client"]` 指向构建产物；宿主 `/plugins/??<pkg>/client.js` combo 加载与 HMR（按 mtime/ctime/size 派生 rev）。浏览器入口导出 `inject`（`remote`、`slots`、`locale`）、`stylesheets`、`apply(ctx)`。
- 插槽（0.3.0-rc.5 实装复核）：`settings.section`（设置分区）、`conversation.session.header.actions`（会话视图标题栏操作区，`list` + `session` scope，标准 props 含 `sessionId`）、`conversation.session.header.utilities`、`sidebar.panellist`、`main`；`plugins.detail.actions` 与 `conversation.input.left` 为早期社区/旧版考察项，不再作为本插件模式开关落点（ADR-014）。宿主 UI 原语来自 `@deepseek-ai/dsh-client-ui-primitives`，样式由插件 `meta.stylesheets` 托管并随 HMR/卸载清理；不得直接操作宿主 DOM 或引入独立主题。
- 快捷键：`ctx.shortcuts`（社区代码使用 `dsh-client-shortcuts/client` 注册命令）；缺失时 UI 仍可点击切换。

### 3.6 其他能力（可选）

- `ctx.jobs`：后台任务句柄（状态、日志、取消）；0.4.0-alpha.1 调整了 detach 语义。用于 `pstack_script` 长任务，缺失时退回内部 job 表 + 前台超时。
- `ctx.llm` / `ctx.modelController.catalog()`：实时模型目录（providers、models、efforts、defaultEffort、失败信息）。plus 的 `ModelCatalogService` 统一从这里取并缓存 30 秒。
- `ctx.sandboxPolicy`（`dsh-sandbox-policy`）：`pstack-readonly` 预设需要只读工具/Sandbox 约束；M0 确认 0.3.0-rc.5 的调用签名（社区代码在 0.4.0-alpha.1 使用 `setSandboxMode('readonly', owner)` 一类接口）。
- `ctx.webServer`：若非 Remote 路径不可行，可注册同源只读路由兜底；但**优先 Remote**，不新增独立 HTTP 面，减少攻击面与鉴权复杂度（FR-SEC-05）。

## 4. 0.4.0-alpha.1 破坏性变更（KB 升级指南摘录 + 对 plus 的影响）

| 变更 | 摘要 | plus 对策 |
| --- | --- | --- |
| Cordis 事件选项 | 第三参不再接受布尔值，改为 `EventOptions` 对象 | 始终传对象/省略；适配封装 `onCompat` |
| `agentCarrier` → `scopeTarget` | Agent 载体定位改名 | 适配层只在 probe 通过时使用；不直接 import |
| 子代理父选项 helper 移除 | `subagent-parent-options` 被 `parent.model.current()`、`resolveChildAgentOptions`、`resolveChildDepth` 取代 | 自己实现纯函数 `resolveRole`；传给 `startActivation` 的公开选项字段，M0 双版本核对 |
| Workspace 身份/环境 | 以 workspace id 与环境变量传递为准 | 不依赖 workspace 绝对路径字符串做全局 key |
| 辅助模型 / job detach 等 | 新增能力与语义调整 | 探测 + 默认关闭，不作为核心路径依赖 |
| 客户端/重载细节 | 随宿主重启/HMR 的 release 匹配更严格 | 客户端不缓存跨 release 状态；远程数据每次挂载重取 |

完整清单见 KB `extra/upgrade-guide/v0.4.0-alpha.1/`；M0 会把与 plus 相关的 4 篇指南（`cordis-event-options`、`agent-carrier`、`subagent-parent-options`、`workspace-identity-by-id`）的接口形状抄进适配层契约测试夹具。

## 5. 宿主性能与安全边界（不可突破）

1. **不阻塞渲染/启动**：插件 `apply` 同步阶段只做常量与内存注册（技能元数据、工具定义、服务），**不做**网络、子进程、大文件扫描；文件读取延迟到首次使用或空闲微任务。
2. **不劫持 agent loop**：不用 `while` 轮询会话状态；挂 `agent/pre-step` 等生命周期事件（DSH 准则 B.1）。
3. **不改宿主安全策略**：不关闭审批、不越权调用 `interrupt(user)`、不绕过 `subagentModelSelection`、不改宿主 sandbox 模式（除只读预设作用域内的显式只读设置）。
4. **不引入进程级副作用**：不写 PATH、不改全局 git 配置、不在仓库根目录 `bun install`；脚本产物与依赖缓存放 `$DSH_HOME/pstack-plus/` 下。
5. **客户端轻量**：无重型 UI 库；复用宿主 primitives 与 CSS 变量；样式带命名空间前缀 `psp-`；避免全局选择器污染宿主。
6. **错误边界**：所有对外调用（LLM 目录、子代理、脚本、文件）都有超时/取消/大小上限；最坏情况只让单次工具调用失败并返回 `PSTACK_*` 可读错误，不抛未处理 rejection。

## 6. 关键不确定项（M0 探针清单输入）

- `0.3.0-rc.5` 的 `ctx.skills.registerProvider` 精确字段（`rank` 范围、`invocation`、`resourceBase`、`whenToUse`）与 `skills/change` 触发方式。
- `0.3.0-rc.5` 的 `ctx.subagents.startActivation` 选项形状与 `capabilities` 字段名；`agentOptions` 的确切键（`provider`/`model`/`reasoning_effort`?）。
- `ctx.subagentModelSelection` 在 0.3.0-rc.5 是否已存在、返回类型是否与 0.4 一致。
- `ctx.agentPresets.register` 的入参（id、label、description、plugins 行、tools 限制）与 `locale` 支持。
- `ctx.tools.restrict` / `setSandboxMode` / `ctx.jobs` 是否存在及签名。
- 压缩事件、会话创建/恢复事件的公开名称与载荷字段。
- 客户端插槽名 `settings.section`、`conversation.session.header.actions`（0.3.0-rc.5 实装已确认）、`sidebar.panellist`、`main` 与 `slots.register` 签名；`conversation.input.left` 仅作历史考察，不用于模式开关；`ctx.locale`/`ctx.shortcuts` 命名空间。
- Typert 服务注册与 `ctx.remote.$mount` 的 0.3 形状。

> **0.5.0 实证回写（来自宿主 0.3.0-rc.5 实装源码与隔离冒烟）**：① `storageDomain` 可用：`open(domain, version, schema)` 返回带 `KvTable`（`get/put/delete/update/entries/keys/size`）的域句柄，`Domain.close()` 幂等；插件接入域 `pstack_plus_sessions`。② Gateway/Typert Remote：宿主 `dsh-api-gateway` 识别 `type:'service'` 服务，读取实例 `typertRemote={service,serviceKey,namespace}` 并按原型标记 `@deepseek-ai/dsh-typert-protocol/remote-methods`（`{version:1, methods:[{method:'read', invocation:{kind:'direct'}},{method:'write', ...}]}`）解析单参数普通方法；客户端贡献 descriptor 含 `id/service/namespace/method/implementation/invocation:{kind:'direct'}/parameters:[{name:'input',wire:'input',source:'json',codec}]/result`，严格 codec 为 `{mode:'strict',typeSymbol,create:()=>({parse})}`；客户端经 `ctx.get('remote.pstackPlus')` 获取命名空间方法。③ 子代理 provider 仅 `fork`（`capabilities: {agentOptions:true, agentPreset:false, outputSchema:true, depthLimit:true}, inheritsParentContext:true`），`agentPresets.list()` 返回数组（含 `id/broken`）；因此委派预设实机走 `prompt-fallback`（ADR-010），不复制标准预设 YAML。④ 实机 `ctx.reflect.provide`/`ctx.provide` 注册 `pstackPlus` 服务成功，冒烟断言 `capabilities.typertRemote=true` 与 `remote.service_registered`。
>
> **0.8.0 插槽实证回写（本机 0.3.0-rc.5 实装源码）**：`conversation.session.header.actions` 与 `.utilities` 均为 `list` + `session` scope，owner props 仅占位字段（`children?: never`），条目从标准 Session props 获取确定存在的 `sessionId`；标题栏 `.titleRow` 最小高度 30px、面包屑按钮高 28px。`conversation.session.panel.section` 存在于较新 KB 快照但 0.3.0-rc.5 bundle 中 0 次出现，不能作为当前验证基线的唯一落点。`ModeToggle` 按 ADR-014 注册到 `conversation.session.header.actions`（id `pstack-mode`, order 30），移除 `conversation.input.left`；`slots.inject` 随 owner 声明/折叠自动挂载与清理。

> **0.11.0 宿主 0.4.0-rc.2 实证回写（2027-01-01 隔离真机冒烟）**：① 能力快照新增实装 `spawnProvider`（同时保留 `forkProvider`/`subagentProvider`），子代理适配器选中 `spawn`；provider 声明 `agentPreset` 支持、`inheritsParentContext=false`，但 `agentPresets.list()` 为空，故 `preset_strategy.strategy=prompt-fallback`、`reason=host-preset-registry-empty`，默认仍走受控 persona 前缀（ADR-010 不变）。② `storageDomain` 域 `pstack_plus_sessions` 仍连接健康：`backend=storageDomain/domainAttached=true/domainHealthy=true/domainErrors=0`。③ `tools.restrict` 可用，工作流模式仍能 deny `subagent, subagent_fork`。④ 客户端插槽 `conversation.session.header.actions` 仍存在，`pstack-mode` 注册成功且 `pluginInputLeft=false`。⑤ 60 技能编译哈希 `91b931da52d5528014ee004a2be47b6ba630463c1b34ce62c5fb7062fc16e5d6`、7 工具、API origin guard 403、无 `bootstrap_failed`。⑥ 探针覆盖的 C-14 `ctx.jobs`、C-17 Config 表单、C-18 `sandboxPolicy` 仍未启用，继续按既有降级方式运行。

> 以上每条都给 [22 路线图](../05-验证与交付/22-实施路线图与风险登记.md) 的 M0 探针脚本提供目标；探针结论回写本表与 [12 适配层设计](../04-架构与设计/12-详细设计-DSH适配与兼容性层.md) 的 C-* 能力矩阵。