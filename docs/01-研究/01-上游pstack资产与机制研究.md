---
title: 上游 pstack 资产与机制研究
doc_id: research-upstream
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - https://github.com/backnotprop/pstack@8b6f0a1
  - scratch 克隆实盘清单（2026-12-28 盘点）
derived_from: []
---

# 上游 pstack 资产与机制研究

> 研究对象：[backnotprop/pstack](https://github.com/backnotprop/pstack)（顶层 `plugin.json` 声明 `pstack` `0.15.51`，镜像自 `cursor/plugins/pstack`，浅克隆 HEAD `8b6f0a1f7f2bb11009816b76701f03ed5ebb56c7`，提交日期 `2026-12-24`，MIT，作者 Lauren Tan / poteto）。本文所有数字均来自 2026-12-28 的本地实盘统计，不含推测。

## 1. 结论摘要

1. **pstack 不是代码库，而是一套“提示词驱动的工程工作流系统”**：核心资产是 60 个技能包（SKILL.md 为主的文本）、22 个 playbook、24 条工程原则、2 个专职代理 persona，以及少量“把确定性工作从模型手里拿走”的脚本（watch-pr、statechart、worktree-audit、log.sh）。
2. **它深度绑定 Cursor 的运行时词汇**：`Task` 子代理调用、`subagent_type`、`AskQuestion`、`.cursor/rules/pstack-models.mdc`、Cursor 模型 slug（如 `claude-opus-5-5-xhigh-fast`）、`cursor-team-kit` 的 `/deslop`、/control-ui、/control-cli，以及 `environment: "cloud"` 工作树。移植到 DSH 的本质工作是**把这些运行时假定换成 DSH 的原生能力，而不是把 Markdown 拷过来**。
3. **59/60 个技能声明 `disable-model-invocation: true`**（仅 `setup-pstack` 允许模型主动调用）。这些技能是“用户显式触发的操作手册”，移植后仍必须保持“用户可调用、模型不可自动发现”的语义，否则会被模型误触发、污染上下文，或让功能看起来“消失了”。
4. **上游自身留了多 harness 适配规则**（Harness 一节 + `docs/harness/{claude-code,antigravity,hermes}.md`），但适配方式是“模型现场读规则自行翻译”，没有 DSH 条目，也没有可验证的构建产物；对 DSH 的 `pstack_subagent`、技能目录、预算/模型策略、侧车状态都无对应物。
5. **脚本层存在真实的环境门槛**：`watch-pr` 用 `#!/usr/bin/env bun` + `commander@14`；`statechart` 需要 Node 22.18–22.x / Node ≥23.6 / Bun ≥1.1.5 / Deno ≥2；TLA+ 走 `mise` 安装 TLC + Java（首次需联网），Lean 4 固定 `v4.34.1`。桌面 GUI 的 PATH 与 shell 环境不保证这些条件，必须有 doctor 与无 PATH 运行时策略。
6. 上游没有面向“插件行为”的自动化测试（没有对 SKILL.md 的 lint、没有对模型 slug 有效性的校验、也没有变换回归样本）。这意味着 plus 必须有**自己的漂移门禁、技能适配编译测试与宿主契约测试**，否则上游一升级就静默失效。

## 2. 资产规模与分布（实盘）

| 维度 | 数量 | 说明 |
| --- | --- | --- |
| 技能目录 | 60 | `skills/<name>/SKILL.md` 全部存在；无缺 frontmatter 的目录 |
| 其中原则（principle） | 24 | Core 10、Architecture 6、Verification 5、Delegation 2、Meta 1 |
| 其中 playbook | 22 | 位于 `skills/poteto-mode/playbooks/*.md`，由 `poteto-mode` 路由 |
| 其中模式/入口技能 | 2 | `poteto-mode`（总纲）、`setup-pstack`（唯一模型可调用） |
| 其余工作流技能 | 34 | `architect`、`swarm`、`interrogate`、`arena`、`deslop`、`statechart`、`create-verification-skill` 等 |
| 专职代理 persona | 2 | `agents/poteto-agent.md`、`agents/comment-sicko.md`；另有 `skills/poteto-mode/worker.md` |
| 技能引用的 `references/` 目录 | 7 | 主体参考资料与模板 |
| 文本文件（md/ts/yaml/json/py/sh，去 `.git`） | 325 个，≈ 1391.7 KB | 技能区 `skills/` 含 665 个文件、≈ 3707.2 KB（含测试夹具/语料） |
| 最大文本文件 | ≈ 263 KB | 语料/测试数据类文件，不参与提示词注入 |
| 文档指南 | 11 篇 `docs/guide/*.md` + 6 张图片 | 面向人的安装、模式、技能说明 |
| 自动化 | `automations/benny/**`（12 文件） | Cursor Automations 绑定，DSH 侧不可直接复用 |
| harness 适配文档 | `docs/harness/{claude-code,antigravity,hermes}.md` + `poteto-mode` Harness 节 | 面向 Claude Code / Antigravity / Hermes 的映射；无 DSH |

### 2.1 技能分类清单（用于 UI 分组与适配编译规则）

| 分组 | 代表技能 | 调用策略 | 备注 |
| --- | --- | --- | --- |
| 模式总纲 | `poteto-mode` | manual-only | 总规则 + 原则触发 + 模型/子代理默认值 + Harness 映射；所有 playbook 的入口 |
| 配置 | `setup-pstack` | **model + user** | 写角色模型配置；DSH 版必须改为走 `pstack_models` + `pstack_setup` |
| 委派/评审路由 | `architect`、`swarm`、`interrogate`、`arena` | manual-only | 设置自己的 `subagent_type` 与模型列表；依赖角色模型配置 |
| 工程流程 | `feature`、`bug-fix`、`perf-issue`、`hillclimb`、`refactoring`、`prototype`、`visual-parity`、`trace-forensics`、`runtime-forensics`、`eval`、`create-verification-skill`、`create-formal-verification-skill`、`authoring-a-skill` | manual-only | 多数由 playbook 调度，也可单用 |
| 写作/表达 | `unslop`、`technical-writing`、`no-comments`、`deslop`、`humanize` | manual-only | 纯提示词规则，DSH 侧只需词汇适配（`deslop` 的 trigger 改为「重读 diff 自删 AI slop」） |
| 诊断/验证 | `statechart`、`watch-pr`（脚本嵌入 `poteto-mode`）、`show-me-your-work`、`benchmark-checklist` | manual-only | 带脚本与外部工具链 |
| 原则 | 24 个 `principle-*` | manual-only | 只被总纲与 skill 正文按名引用，不直接面向用户 |

### 2.2 22 个 playbook

`investigation`、`bug-fix`、`perf-issue`、`hillclimb`、`runtime-forensics`、`trace-forensics`、`feature`、`refactoring`、`prototype`、`visual-parity`、`authoring-a-skill`、`eval`、`babysit`、`shipping`、`autonomous-run`、`autopilot-full`、`autopilot-stack`、`session-pickup`、`pause-safely`、`multi-phase-plan`、`worktree-cleanup`、`opening-a-pr`。总纲要求先把步骤复制进 todo 工具，再按步执行；没有匹配 playbook 或跨切面/无人值守任务路由到 `figure-it-out`。

### 2.3 两个专职代理

- **`poteto-agent`**：24 条原则的通用执行者；要求“先读 `worker.md`”、用平实句、每步验证；`poteto-mode` 要求其 prompt 第一行是 `Read <path>/worker.md before anything else.`。
- **`comment-sicko`**：只读评审者，默认不改代码；用于 PR/评论审查。
- `worker.md`：所有被派发 worker 的第一入口，定义“读文件 → 做事 → 报告证据”的规则。

## 3. 工作机制（业务闭环）

```
用户显式触发 /poteto-mode（manual-only skill）
  ├─ 首轮：复述目标 + 最小改动，然后直接做（可逆不询问）
  ├─ 代码前：命名数据形状 → architect / swarm / arena / interrogate
  ├─ 写作前：unslop / technical-writing；提交前：deslop；评审前：no-comments
  ├─ 匹配任务到 playbook → 复制步骤到 todo → 逐步执行
  ├─ 派发子代理：subagent_type: poteto-agent（或路由技能自定），
  │    model 来自角色设置（~/.cursor/rules/pstack-models.mdc 等），
  │    默认 run_in_background + agent 模式 + 文件指针而非内联上下文
  ├─ 长任务：show-me-your-work 决策日志 + 定时检查点
  └─ 结束：Prove It Works —— 对真实产物验证，不拿“能编译”当证据
```

角色模型文件（`~/.cursor/rules/pstack-models.mdc` / `~/.claude/rules/pstack-models.md` / `~/.agents/pstack-models.md`）包含 `# defaults: 3`、`# budget: <large|medium|small>` 与 9 个角色行：

| 角色 | 上游默认（Cursor slug） | 说明 |
| --- | --- | --- |
| `feature, refactoring` | `claude-opus-5-5-xhigh-fast` | 代码/重构 |
| `bug-fix` | 同上 | 缺陷修复 |
| `perf-issue` | 同上 | 性能问题 |
| `hillclimb` | 同上 | 指标爬坡 |
| `judgment and prose` | 同上 | 写作与判断 |
| `arena runners` | 3 模型列表（Fable 5.2 / Opus 5.5 / Gemini 4 Neon） | 列表长度 = 扇出数 |
| `arena cross-judge pool` | Opus / Gemini 列表 | 只选与父模型不同厂商的一个 |
| `swarm workers` | `claude-opus-5-5-high-fast` | 机械编辑/验证 |
| `interrogate reviewers` | 3 模型列表 | 评审团列表 |

预算语义：`large` 保持、`medium` 降 1 级、`small` 降 2 级；阶梯 `xhigh > high > medium > low`；任何角色不超过 `xhigh`；`inherit-parent`/`auto` 表示跟随父会话模型。这些语义构成 plus 的数学模型基线（见 [09 数学模型与算法设计](../03-模型与算法/09-数学模型与算法设计.md)）。

## 4. Cursor 耦合量化

对 `skills/**/*.md` 做词频扫描（匹配次数）：

| 词汇/模式 | 命中次数 | 含义 | DSH 侧处理方向 |
| --- | --- | --- | --- |
| `Task`（子代理调用） | 66 | Cursor `Task` 工具 | 编译为 `pstack_subagent`；`subagent_type` 映射为 `agent_preset` |
| `subagent_type` | 14 | Cursor 子代理类型字段 | 映射 `agent_preset: general\|poteto-agent\|comment-sicko\|pstack-readonly` |
| `AskQuestion` | 5 | 结构化提问工具 | DSH 无同名工具：改为正文编号选项或宿主可用提问工具 |
| `.cursor` 路径 | 21 | `.cursor/skills`、`.cursor/rules`、规则文件 | 改为 DSH 技能目录 / `$DSH_HOME/pstack-plus/` 配置路径 |
| `pstack-models` | 23 | 模型配置文件引用 | 改为 `pstack_roles` / `pstack_setup` 与 `$DSH_HOME/pstack-plus/models.json` |
| `cursor-team-kit` | 8 | `/deslop`、`control-ui`、`control-cli` 来源插件 | 无该插件时按总纲 Harness 节的自删/自动化替代 |
| `Bugbot` | 15 | Cursor 评审机器人 | 中性化为“外部评审机器人评论”，只按内容判断 |
| `claude-opus` / `gemini-` 等 slug | 35 / 19 | Cursor 模型名 | **不翻译成假 slug**；移除硬编码，改角色→路由解析（ADR-004） |
| `/loop` | 11 | Cursor/Claude 内置循环命令 | 改为定时 shell 等待/宿主可用调度；无则文本说明 |
| `poteto-agent` | 30 | 代理类型名 | 映射为注册的 preset 名 `poteto-agent` |

**结论**：仅靠“把 SKILL.md 原样注册进 DSH + 一句 Harness 提示”会让技能正文继续指示模型调用不存在的 `Task`、读取不存在路径、填写不存在模型名。需要**确定性的构建期适配编译**（见 [13 技能库与适配编译管线](../04-架构与设计/13-详细设计-技能库与适配编译管线.md) 与 ADR-003）。

## 5. 脚本与外部依赖

| 脚本 | 入口/运行时 | 依赖 | 关键约束 |
| --- | --- | --- | --- |
| `watch-pr`（`poteto-mode/scripts/watch-pr/`，10 个 TS 文件，约 136 KB 源码+测试） | `watch-pr` wrapper：`#!/usr/bin/env bun`；`bootstrap.ts` 自动 `bun install` | `bun`、`commander@14`、GitHub CLI (`gh`) 或等价 token、`git` | 首次运行会联网装依赖；需要 cwd 指向 git 仓库；轮询/等待语义由 `cli.ts` 控制 |
| `worktree-audit.sh` | POSIX sh（6.9 KB） | `git`、`sh` 工具链 | Windows 原生桌面无 POSIX sh 时只能提示或跳过 |
| `statechart`（`statechart/scripts/`，约 70 KB TS） | `statechart` wrapper：探测 `node`（22.18–22.x / ≥23.6）、`bun` ≥1.1.5、`deno` ≥2.0；Windows 明确要求 `node --disable-warning=ExperimentalWarning` | TLA+：`mise` 首次安装 TLC + Java（需联网）；Lean：`v4.34.1` toolchain | `--out` 必须指向仓库外 scratch；数据文件/产物不能写回 checkout（SKILL.md 明文要求） |
| `log.sh`（`show-me-your-work/scripts/log.sh`） | POSIX sh | 无 | 追加 TSV 决策日志到模板位置 |
| `bootstrap.ts` | Bun | `bun install` | 会写 `node_modules` 与 lockfile；不可在未授权仓库根目录随意触发 |

**设计含义**：
- 不能假设桌面宿主进程 PATH 里有 `node`/`bun`/`gh`/`mise`/`java`/`lean`；需要 **运行时发现 + 从宿主自带 Node 复用 + doctor 报告**（ADR-006）。
- 脚本执行必须走白名单与参数 schema，禁止模型自由拼 shell 命令；`watch-pr` 的自动安装应在插件自己的缓存目录完成而不是污染用户仓库。
- `statechart` 的 scratch 约束要在运行器层强制（`--out` 强制重写到临时目录或校验在仓库外）。

## 6. 上游自带的 harness 适配与不足

`poteto-mode` 的 Harness 节给出了 6 组映射：子代理工具名、模型设置文件、模型 slug 翻译、会话 transcript 位置、技能目录、提问工具，以及“pstack 不携带的工具”（`create-skill`、`deslop`、`control-ui`、`control-cli`、`/loop`）。`docs/harness/*.md` 进一步给出 Claude Code / Antigravity / Hermes 的工具与路径映射。

不足（即 plus 的机会）：

1. **没有 DSH 条目**：DSH 的子代理不是 `Task`，模型不是 Cursor slug，技能不是 `.claude/skills`，提问不是 `AskQuestion`。
2. **适配靠模型自觉**：同一段适配规则要在每个技能、每次会话里重新读，模型漏读就退化；没有编译产物可测试。
3. **无 drift 防护**：上游升级（改名/新增技能/改默认模型）时，任何本地改写都可能默默失效。
4. **脚本是“本地 POSIX 假设”**：Windows 桌面、无 PATH、无网络、无 bun 的真实环境未覆盖。
5. **无状态**：模式开关、检查点、预算等只存在于会话上下文里；压缩/恢复/重启即丢。

## 7. 对 plus 的直接约束（研究结论 → 需求）

| 发现 | 约束/需求映射 |
| --- | --- |
| 59/60 manual-only | `FR-SKILL-02`：默认 `modelInvocable:false, userInvocable:true`，仅 `setup-pstack` 例外 |
| `disable-model-invocation` 语义在 DSH 的 `invocation` 上如何落地 | 待 M0 探针验证 0.3.0-rc.5 的 skill provider 字段与 UI 表现 |
| Cursor 词汇高密度 | `FR-SKILL-03`：构建期适配编译 + override 台账 + 漂移门禁 |
| 模型 slug 不在 DSH 目录中 | `FR-MODEL-02/03/04`：角色→实时路由；不编造 slug；预算只调 effort |
| 子代理有 `subagent_type` + 固定模型 | `FR-DELEGATE-01/02/03`：preset + 角色路由 + 继承父模型 |
| 脚本依赖 bun/gh/mise/java/lean 与网络 | `FR-SCRIPT-01/02/03/04` + doctor |
| 无状态、无检查点 | `FR-MODE-01/02/03/05`：会话侧车 + pre-step 注入 |
| 无 lint/无漂移门禁 | `FR-SKILL-05`、`NFR-MAINT-03` |
| 上游 MIT | 发布合规：保留版权与许可，写 `PROVENANCE`（见 [21](../05-验证与交付/21-发布兼容与分支规范.md)） |

## 8. 待 M0 进一步确认的事实

- 60 个技能文本中 `poteto-agent` 的首次读取路径要求（`Read <path>/worker.md before anything else.`）在 DSH 子代理（preset 注入 prompt）下是否会因相对路径/绝对路径不可达而失效；需要在真机里验证 `resourceBase` 绝对路径注入。
- `watch-pr` 是否可脱离 Bun 在宿主 Node（v24 级别）直接运行（TS 类型擦除 + `commander`），若可行可去掉 Bun 硬依赖；否则 doctor 引导安装 Bun。
- `statechart` 的 TLC/Lean 流程在桌面无 `mise` 时的报错结构与可重试性。
- 上游 `docs/guide` 中是否还有未纳入 `skills/` 的强制规则（M0 用 grep 全量比对引用路径）。