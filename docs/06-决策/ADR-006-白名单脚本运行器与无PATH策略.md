---
title: ADR-006 白名单脚本运行器与无 PATH 策略
doc_id: adr-006
status: current
version: 0.11.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/04-架构与设计/15-详细设计-脚本运行器与Doctor.md
  - docs/04-架构与设计/17-详细设计-安全威胁模型与隐私.md
derived_from:
  - design-scripts
  - design-security
---

# ADR-006：白名单脚本运行器与无 PATH 策略

- **状态**：已采纳（R1 设计基线）
- **日期**：2026-12-28

## 背景

上游 `pstack` 附带多个确定性脚本资产：`watch-pr`（TypeScript + `bun` + `commander` + `gh` + `git`，约 136 KB/10 文件）、`worktree-audit.sh`（POSIX sh）、`statechart`（Node/Bun/Deno + TLA+ TLC/Java 或 Lean 工具链，~70 KB TS）、`show-me-your-work/log.sh` 以及可内建的 `decision-log`。用户环境是 Windows 桌面宿主，不一定有 `sh`、`bun`、`mise`/Java；同时插件脚本能力必须防命令注入、路径逃逸和资源耗尽。

## 决策

1. **仅白名单脚本可执行**（5 个）：`watch-pr`、`worktree-audit`、`decision-log`、`statechart-tla`、`statechart-lean`。工具 `pstack_script(action="run"|"list"|"jobs"|"cancel"|"doctor")` 不接受任意命令或路径；脚本名映射到参数 schema 与 argv 构造器（**结构化字段直传 argv，不经过 shell**，无 `sh -c`、无字符串拼接、无 `eval`）。
2. **运行时发现**：`watch-pr` 优先用宿主 Node（实机 `v24.22.3`）直接运行上游 TS（若 M0 验证类型剥离可运行，必要时随包携带最小 `commander` 或用宿主可用的替代入口）；不可用时尝试 `bun`；都不可用 → doctor 报 `PSTACK_SCRIPT_DEPS_MISSING` 并给可操作安装提示，不静默失败。`statechart-*` 需要的外部工具链（`mise`、TLC+Java、Lean）在 doctor 中逐项检查版本，首次自动安装需联网的步骤（`mise` 装 TLC/Java）作为明确告知的慢操作执行或提示用户手动执行。
3. **路径与越界**：脚本目录解析后 `realpath` 必须仍在插件安装目录内（防符号链接逃逸）；所有输入/输出路径参数检查必须在 cwd/授权根之内；`statechart --out` 强制重写为 `$DSH_HOME/pstack-plus/scratch/<runId>`（仓库外）；`--tactics` 仅接受目录或 `.tla`（拒绝 `.tla` 时给清晰错误）；默认 cwd=会话工作区（无则 scratch）。
4. **环境白名单**：子进程只继承安全变量（`PATH`、`HOME`/`USERPROFILE`、`TMP*`、`SYSTEMROOT`、`COMSPEC`(必要)、`LANG`），绝不传 `DSH_*`、`OPENAI_*`、`ANTHROPIC_*`、`*_KEY`、`*_TOKEN`、`*_SECRET`、`GITHUB_TOKEN`、`GH_TOKEN` 等；`gh auth` 由用户自己环境配置，插件不读取 token。
5. **限额与生命周期**：单次超时默认 120 s（可配上限 600 s），输出每流上限 256 KiB 并截断标记；全局并发上限 2；取消/超时/卸载时按平台杀进程树（POSIX 进程组 TERM→KILL；Windows `taskkill /T /F`，M3 评估 Job Object）；支持 `background=true` 转 job（`ctx.jobs` 可用则用，否则内部有界表），终态 LRU + TTL 清理。
6. **无 PATH 策略**：不依赖 shell 通配/PATH 查找用户输入；可执行文件（node/bun/gh/git/mise/lean）通过发现器在已知候选路径 + PATH 中定位并记录绝对路径用于诊断；找不到就报缺失而非尝试 shell 展开。Windows 无 POSIX sh 时 `worktree-audit` 明确标记不可用并给 hint（不偷偷启用 WSL）。
7. `scripts.enabled` 为总开关（默认 `true`），安全要求高的场景可关闭，所有脚本相关工具返回 `PSTACK_SCRIPT_DISABLED`。

## 备选方案

| 方案 | 缺点 | 未采纳 |
| --- | --- | --- |
| `child_process.exec(command)` 拼字符串 | 命令注入风险；引号/转义/平台差异不可控 | ✅ 禁止 |
| 内置 shell 解释器执行 `worktree-audit.sh` | 需 sh 运行时，Windows 无保证；增加依赖与攻击面 | ✅ 未采纳（后续如需可单独评估） |
| 让模型直接 `bash` 跑脚本 | 不受白名单/限额/环境约束；与用户安全要求冲突 | ✅ 未采纳 |
| 把 `gh`/`git`/`mise` 打包进插件 | 体积大、许可/更新复杂、平台二进制不可移植 | ✅ 未采纳（只发现/诊断） |

## 影响

- 正面：注入面几乎为零；输出与超时受控；无 PATH/无工具环境有明确诊断；跨平台可工作；子进程不会泄漏；卸载可清理。
- 负面：功能受外部工具可用性限制（`gh`、`mise`/Java、Lean、sh）；脚本升级需同步适配参数；Windows 上部分脚本降级。
- 相关需求：FR-SCRIPT-01..06、FR-SEC-02/03；测试：TC-SCRIPT-01..06、TC-SEC-02/03；安全红线均在 17 号文档列出。