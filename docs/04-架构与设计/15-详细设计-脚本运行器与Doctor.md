---
title: 详细设计：脚本运行器与 Doctor
doc_id: design-scripts
status: current
version: 0.11.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - docs/01-研究/01-上游pstack资产与机制研究.md（脚本依赖实盘）
  - docs/03-模型与算法/09-数学模型与算法设计.md §9 §10
derived_from:
  - arch-overview
  - model-algo
---

# 详细设计：脚本运行器与 Doctor

> 覆盖 `FR-SCRIPT-01..06` 与 `FR-SEC-02/03`。核心立场：**模型永远不能自由拼 shell 命令**；只有白名单脚本、结构化参数、受控运行时、受控目录与硬上限（ADR-006）。
>
> **0.5.0 实现状态**：`DoctorService` 拆分为 `doctor-service.ts`（编排/耗时/异常收敛）、`doctor-checks-system.ts`（宿主版本与能力、配置、角色配置、数据目录、`storage.domain` 存储后端、技能、模型目录、角色解析、`presets` 委派预设通道）与 `doctor-checks-runtime.ts`（gh/git/node/sh/可选工具链、脚本运行器、`workflow.toolRestriction`、Web API 与 UI 通道），端口类型在 `doctor-types.ts`；`presets` 检查输出 `native=[...] prompt-fallback=[...]` 与原因/provider；`storage.domain` 报告 `storageDomain` 已连接 / 文件回退 / 域打开失败告警；每项检查独立计时与异常隔离，整体 `overall=ok|degraded|fail`。

## 1. 组件与职责

```
guard/pstack_script 工具（host/tools/script.ts）
   └─ app/script-service.ts  # 校验→信号量→spawn→采集→截断→清理→job 状态→日志
        ├─ domain/script/registry.ts     # 白名单表与参数 schema
        ├─ domain/script/limits.ts       # 硬上限常量
        ├─ domain/script/exit-codes.ts   # 退出码映射
        ├─ ports: SpawnPort / FsPort / ClockPort / JobsPort / ObservabilityPort
        └─ host/adapters/runtime.ts      # 运行时发现（process.execPath 等）
app/doctor-service.ts       # 工具链探测 + 能力矩阵 + 修复建议 + 缓存
```

## 2. 白名单脚本目录（FR-SCRIPT-01）

| scriptId | 上游资产 | 入口（首选 → 回退） | 依赖工具 | cwd 策略 | 可写范围 | 默认超时 | 参数 schema（要点） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `watch-pr` | `skills/poteto-mode/scripts/watch-pr/**` | 宿主 Node（`process.execPath`，TS 类型擦除 + 解析内置 `commander`）→ `bun`（若存在） | `gh`（已认证）、`git` | **会话工作区**（realpath 必须在工作区根内） | 禁止写仓库；依赖缓存写 `$DSH_HOME/pstack-plus/scratch/deps/watch-pr/` | 120 s（轮询型命令可用 `background:true`） | `{action: enum, pr?: number, repo?: string, interval?: number, ...}`（以上游 `cli.ts` 选项为准，M0 对齐后固化为 JSON Schema；未知字段拒绝） |
| `worktree-audit` | `skills/poteto-mode/scripts/worktree-audit.sh` | Windows 无 `sh` 时 **不可用**（doctor 明示）；POSIX：`sh` 脚本 + `git` | `sh`、`git` | 会话工作区 | 只读（审计输出到 stdout） | 30 s | `{args?: []}`（仅只读审计开关） |
| `decision-log` | `skills/show-me-your-work/scripts/log.sh` + 模板 | 运行器内建 **Node 实现**（不依赖 sh；行为对齐上游 TSV 格式） | 无 | 会话工作区 | 默认 `$DSH_HOME/pstack-plus/scratch/decision-log/`；仅当 `workspace:true` 时写 `<workspace>/.pstack/decision-log.tsv`（≤1 MiB，追加） | 5 s | `{entry: string(≤2000), workspace?: boolean}` |
| `statechart-tla` | `skills/statechart/scripts/**` | 宿主 Node（v24.22.3 满足 ≥23.6）→ `bun` → `deno` | TLC+Java（经 `mise` 首次安装，需联网） | 输入文件须在会话工作区或 scratch；cwd 为 scratch | 强制 `--out <scratch>/statechart/<rand>`；不写仓库 | 180 s（首次安装工具链可到 600 s） | `{spec: string, config?: string, view?: string, timeoutMs?}`（`--tactics` 仅 lean） |
| `statechart-lean` | 同上 | 同上 | Lean `v4.34.1`（`lean`/`lake` 在 PATH 或 mise） | 同上 | 强制 `--out <scratch>/statechart/<rand>` | 300 s | `{file: string, theorem: string, view?: string, tactics?: boolean}` |

**不变量**：
- 未知 `id` → `PSTACK_SCRIPT_UNKNOWN`（附可用 id 列表）；不对任何 shell 字符串求值。
- 上游脚本文件**不修改**；`watch-pr` 的 `bootstrap.ts` 自动 `bun install` 行为不执行——依赖预置/解析由运行器在 `scratch/deps` 完成或直接使用插件随包携带的 `commander` 解析（M0 二选一并在 doctor 中体现）。
- 上游脚本的 stdout 被当作**不可信文本**采集（截断、去控制字符、脱敏），不拼接进任何系统提示。

## 3. 运行时发现（FR-SCRIPT-03）

### 3.1 查找顺序

| 工具 | 探测方式（无 shell） | 说明 |
| --- | --- | --- |
| `node`（宿主内置） | `process.execPath`（运行插件的宿主 Node，实测 v24.22.3） | **永远可用**；无需 PATH；版本从 `process.version` 直接读 |
| `bun` | `PATH` 解析（Windows 仅查 `.exe`，不执行 `.cmd`）；已知目录（`~/.bun/bin`、`%USERPROFILE%\.bun\bin`） | 版本：`bun --version`（超时 800 ms，只取首行） |
| `gh` | 同上；Windows 首选 `gh.exe` | 认证：`gh auth status` 退出码 0/1（不读 token、不输出 stderr 原文，只记 `authed:boolean`） |
| `git` | 同上 | `git --version` |
| `rg` | 同上（可选） | 仅辅助信息 |
| `mise` | 同上 | statechart 首次安装 TLC/Java 的入口 |
| `java` | 同上（`java -version` 输出在 stderr，仅取版本号） | TLC 运行时 |
| `lean`/`lake` | 同上 | Lean 证明 |

- 解析 `PATH` 时必须用绝对路径列表逐项拼接 + `stat` 存在性检查（不调用 `where`/`which` 子进程，避免 shell）；命中项再跑版本探测（带超时、输出上限 1 KiB）。
- 结果缓存 `runtime-cache.json`（TTL 24 h）；doctor 支持 `refresh:true`；子进程探测总预算 ≤ 3 s（单项 800 ms 并行/串行皆可，禁止拖慢工具调用：`pstack_script` 只对本次所需工具做按需探测，不全量）。
- 任何工具缺失不抛出未捕获异常；doctor 返回 `{tool, available:false, hintKey}`。

### 3.2 修复建议（doctor hints）

| 缺失 | hint（用户可执行） |
| --- | --- |
| `gh` 未安装 | 安装 GitHub CLI 并运行 `gh auth login`；watch-pr 需要已认证的 gh |
| `gh` 未认证 | 运行 `gh auth login`（本插件不会读取或保存你的 token） |
| `bun` 缺失（watch-pr） | 优先使用宿主 Node 直跑；若上游脚本要求 bun，则安装 Bun（`bun.sh`）后重试 |
| `mise`/`java` 缺失（statechart-tla） | 安装 mise 并允许其首次下载 TLC/Java（需网络）；或改用离线已装 TLC |
| `lean` 缺失（statechart-lean） | 安装 Lean 4（`v4.34.1` toolchain）或通过 mise 管理 |
| `sh` 缺失（worktree-audit，Windows） | 该脚本依赖 POSIX sh，Windows 原生不可用；改用 git worktree 手动审计或 WSL（插件不自动启用） |

## 4. 安全执行管线（FR-SCRIPT-02）

```
run(id, rawArgs, exec, opts):
  1. def = registry.get(id)                            # 未知 → PSTACK_SCRIPT_UNKNOWN
  2. if !config.scripts.enabled → PSTACK_SCRIPT_DISABLED
  3. args = validateArgs(def.schema, rawArgs)          # 失败 → PSTACK_SCRIPT_ARG_INVALID（列出字段）
  4. cwd = resolveCwd(def, args, sessionCwd)           # 必须在允许根内（realpath 比较）
                                                       # 符号链接逃逸/.. → PSTACK_SCRIPT_CWD_DENIED
  5. 输入文件路径校验（spec/file/config/view）：必须 realpath 位于 sessionCwd 或 scratch 内；否则拒绝
  6. 运行时解析（按需探测；缺失 → PSTACK_SCRIPT_RUNTIME_MISSING + hint）
  7. env = buildEnv()                                  # 白名单（见 4.1）+ 派生变量
  8. argv = buildArgv(def, args, scratchOutDir)        # 纯函数；--out 强制重写；绝不拼 shell
  9. semaphore.acquire(2)（满 → PSTACK_SCRIPT_BUSY, retryAfterMs=1000；不排队 > 5 s）
 10. job = createJob(...); spawn(argv, {cwd, env, shell:false, detached: posix})
 11. 采集：stdout/stderr 环形缓冲 ≤256KiB/流；超出标记 truncated 并继续 drain
     计时：timeout 到点 → killTree(SIGTERM, grace 2000ms, SIGKILL)
     exec.signal abort → 同 killTree；用户 cancel → 同
 12. 退出/终止 → 退出码映射 → 摘要（≤8KiB；截头保尾）→ 记录日志/指标/审计
 13. job 终态；释放信号量；清理临时 out 目录（保留产物路径清单，scratch 7 天清理）
 14. 返回摘要或 jobId（前台转后台时）
```

### 4.1 环境变量（白名单）

- 允许：`PATH`（限定为系统目录 + 我们解析到的工具目录，不含用户未过滤注入）、`SystemRoot`/`WINDIR`、`ComSpec`（仅 Windows 系统需要）、`HOME`/`USERPROFILE`、`APPDATA`/`LOCALAPPDATA`、`TEMP`/`TMP`、`LANG`/`LC_ALL`、`GH_CONFIG_DIR`/`XDG_CONFIG_HOME`（让 `gh` 找到已有凭据）、`MISE_*` 必要项（按需白名单）。
- **剥离**：`GITHUB_TOKEN`、`GH_TOKEN`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`AWS_*`、`NPM_TOKEN`、`*_SECRET*`、`*_PASSWORD*`、`*_TOKEN*` 等（统一规则：不在白名单的一律不传）。doctor 提示：若用户依赖环境变量里的 GitHub token，建议改用 `gh auth login`。
- 额外派生：`PSP_SCRATCH_DIR`（本次 out 目录）、`NO_COLOR=1`、`GIT_TERMINAL_PROMPT=0`（防交互卡死）、`CI=1`（避免脚本等待 TTY 交互；如上游行为不同 M0 校准）。
- 禁止把宿主进程 `process.env` 整包传入（哪怕过滤几个键）。

### 4.2 路径与 cwd 判定

- `sessionCwd` 来自 `SessionPort.cwd(sessionId)`，M0 实测其绝对化与真实路径；所有比较基于 `fs.realpath`（不存在则逐级父目录 realpath + 拼接剩余段的保守算法）。
- 包含判定使用路径分段比较（大小写不敏感平台按平台规则），不是字符串前缀（防 `/repo2` 冒充 `/repo`）。
- scratch 根：`$DSH_HOME/pstack-plus/scratch/<yyyyMMdd>/<runId>/`；`runId` 为 `crypto.randomUUID()`；所有状态chart 产物放这里。
- `watch-pr` 强制 `cwd = sessionCwd`（不是 repo 子目录）；`worktree-audit` 同。

### 4.3 输出截断与摘要

- 每流环形缓冲 256 KiB；超过时：保留头 128 KiB + 尾 128 KiB，中间标记 `…[truncated N bytes]…`，同时继续读取丢弃（防管道阻塞）。
- 摘要返回 ≤ 8 KiB：优先最后退出码 + 错误行 + 尾部输出；文本做 ANSI 转义剥离、控制字符替换、脱敏（见 17 文档）；结构化字段含 `truncated: true` 与日志文件引用（不用绝对用户路径，给相对 `logs/xxx`）。
- 日志文件只记录脱敏摘要与元数据（scriptId、exitCode、耗时、字节数），**不落完整输出**（防密钥/仓库内容扩散）。

### 4.4 进程树回收

- POSIX：`spawn(..., {detached:true})` → 超时/取消 `process.kill(-pid, 'SIGTERM')` → grace 2 s → `SIGKILL`（失败再单 pid kill）。
- Windows：无进程组信号 → `taskkill /PID <pid> /T /F`（通过 `spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {shell:false})`；taskkill 是系统 exe）；同时尝试 `child.kill()` 兜底。M0 在 Windows 实测孙进程（node→sh→子进程）回收。
- 记录 `killTreeMs` 指标；> 2 s 视为超预算并记 warn。
- 插件卸载时：遍历活跃 job → killTree → 等待全部退出（≤500 ms 预算的清理部分只做发信号与等待短时间，超时后台继续收尾但不阻塞宿主）。

## 5. Job 化与 Doctor（FR-SCRIPT-04/05）

### 5.1 前台 ↔ 后台

- `background:true` 或运行超过 `foregroundMs`（默认 10 s）：转 job，立即返回 `{jobId}`；前台输出缓冲保留供 `pstack_status` 查看尾部。
- 优先用 `ctx.jobs`（C-14）：注册 job 的 title/status/cancel；宿主不支持则用内部表（内存，保留终态 16 条 LRU，日志摘要写 `logs/`）。
- 查询：`pstack_status({verbose:true})` 返回活跃/近期 job 摘要（id、scriptId、status、elapsedMs、exitCode、尾部 1 KiB）；不新增独立工具（保持 7 工具面最小）。
- 取消：`ctx.jobs` 取消回调 / 内部表 API；都会走同一 `killTree` 路径。

### 5.2 Doctor 报告结构

```json
{
  "host": { "version": "0.3.0-rc.5", "capabilities": { "C-01": true, "C-02": false, "...": true } },
  "tools": [
    { "tool": "node", "available": true, "version": "24.22.3", "pathKind": "host-bundled" },
    { "tool": "gh", "available": true, "version": "2.68.0", "authed": true, "pathKind": "path" },
    { "tool": "bun", "available": false, "hintKey": "hint.install.bun" }
  ],
  "scripts": [
    { "id": "watch-pr", "available": true, "missing": [] },
    { "id": "statechart-lean", "available": false, "missing": ["lean"] }
  ],
  "hints": [ { "key": "hint.install.lean", "text": "安装 Lean 4 …" } ],
  "probedAt": "2026-12-28T10:00:00.000Z", "fromCache": false
}
```
- 不包含完整路径（只 `pathKind` + basename 可选）；不含认证 token/用户名/邮箱。
- `/pstack-doctor [--json]` 命令（C-10）与 UI 诊断页共用 `DoctorService.report()`；`/pstack-doctor refresh` 强制重探。

## 6. 退出码映射（FR-SCRIPT-06）

| 退出码 | job/工具状态 | 错误码 | 说明 |
| --- | --- | --- | --- |
| 0 | `succeeded` | — | 成功 |
| 2 | `failed` | `PSTACK_SCRIPT_ARG_INVALID` / `PSTACK_SCRIPT_FAILED`（按脚本约定，如 statechart 对 `.tla` 用 `--tactics` 退 2） | 参数/输入不合法（保留上游语义并附摘要） |
| 124（或运行器超时） | `timed_out` | `PSTACK_SCRIPT_TIMEOUT` | 超时并已 killTree |
| 127（或运行时缺失） | `failed` | `PSTACK_SCRIPT_RUNTIME_MISSING` | 运行时/依赖缺失 |
| 其他非 0 | `failed` | `PSTACK_SCRIPT_FAILED` | 附退出码与尾部摘要 |
| 被取消 | `cancelled` | `PSTACK_SCRIPT_CANCELLED` | 用户/会话取消 |

## 7. 特殊脚本要点（M0 与上游 `cli.ts`/`statechart.ts` 对齐）

1. **watch-pr**：先确认上游 CLI 的全部选项并生成 JSON Schema 映射（不支持的选项不出现在 schema 中）；`bootstrap.ts` 的自动安装不在仓库执行；依赖 `commander@14` 随插件打包或装到 `scratch/deps`；`gh` 必须已认证且 repo 由 cwd 决定（`repo` 参数可选覆盖但格式校验 `owner/name`）；轮询型任务默认 `background:true`，停止用取消 job。
2. **statechart-tla**：输入 `.tla` 必须存在且在允许根内；`--config`/`--view` 同；构造 argv 时**始终** `--out <scratchOut>`（忽略/覆盖用户传入 `--out`）；`--tactics` 对 `.tla` 直接报 `PSTACK_SCRIPT_ARG_INVALID`（对齐上游退出 2 语义）；首次运行需 mise 联网装 TLC/Java，doctor 提前说明；超时放宽到 600 s 上限。
3. **statechart-lean**：输入 `.lean`；`theorem` 非空且长度受限（≤512）；`tactics?: boolean`；固定 toolchain 版本冲突由 doctor 提示；产物同样进 scratch。
4. **worktree-audit**：Windows 无 `sh` 时 `available:false`，工具返回 `PSTACK_SCRIPT_RUNTIME_MISSING` 并给 hint；不偷偷改用 `bash.exe`（WSL 路径不可控）。
5. **decision-log**：内建 Node 实现写 TSV（列：时间、标签、正文、关联 ID），默认 scratch；`workspace:true` 时追加到 `.pstack/decision-log.tsv`（文件名固定，拒绝符号链接目标，超过 1 MiB 返回 `PSTACK_SCRIPT_OUTPUT_LIMIT`）。

## 8. 测试与验收（TC-SCRIPT-01..06）

| 用例 | 断言 |
| --- | --- |
| TC-SCRIPT-01 | 白名单表 5 项；未知 id/未知字段/类型错误全部在 spawn 前拒绝；schema 与上游选项夹具一致 |
| TC-SCRIPT-02 | argv 注入样本（`; rm -rf`、`$()`、换行、`--out=/repo`）只作为字面参数或被拒；cwd 越界（`..`、symlink、大小写、UNC）被拒；env 无敏感键；超时/取消后 `ps` 无残留；输出超限截断并 drain（子进程不挂起） |
| TC-SCRIPT-03 | 伪造 PATH/已知目录：缺失 bun/gh/mise/lean 时 doctor 报告与 hint 正确；watch-pr 在宿主 node 下可用路径被选中；gh 未认证被识别 |
| TC-SCRIPT-04 | 运行 >10 s 脚本得到 jobId；状态查询/取消/终态 LRU；宿主 jobs 缺失时内部表行为一致；卸载后无活跃进程/timer |
| TC-SCRIPT-05 | `pstack_status(verbose)` 返回字段齐全、≤50 ms（缓存命中）；最近错误 ≤20 条；无 secrets/绝对主目录路径 |
| TC-SCRIPT-06 | 退出码映射表全覆盖（0/2/124/127/其它/取消）；statechart 产物只在 scratch；decision-log workspace 模式文件名/上限/符号链接拒绝正确 |
## 0.10.0 实现状态（审计加固）

- **`watch-pr` 轮询模式**：描述符支持 `status_only:false` 进入轮询（不再自动附加 `--status-only`），`interval_sec` 仅在轮询模式允许且范围 5–3600；`ScriptService` 要求轮询必须 `background:true`，前台轮询直接返回 `PSTACK_SCRIPT_ARG_INVALID` 且不占并发/不派生进程；描述符与 `pstack_script` 工具描述同步。
- **脚本超时与清理**：`ScriptExecution` 去掉 `child.pid` 守卫，无 pid 句柄同样按 `timeoutMs` 收敛并保留 `truncated`；`pruneScratch` 校验 `Date.UTC` 往返一致（跳过进位非法日期）并仅在 `remove` 成功时计数。
- **Doctor 资源清理**：`storageDirCheck` 用 `finally` 删除临时探测文件，失败路径不泄漏。
- 用例见 `tests/hardening-resilience.test.mjs`。

## 0.11.0 实现状态（第二轮审计：取消收敛与清理）

- **脚本取消兜底**：`ScriptJobRunner.start()` 先布超时计时再挂 abort 监听；`cancel()` 清除超时并调度 `scheduleKillFallback('cancelled')`（宽限 `SCRIPT_KILL_GRACE_MS + 3000ms`），保留已脱敏摘要与 `truncated`，`timedOut`/`cancelled` 互斥；无 `close` 句柄或预中止信号均按 `cancelled` 收敛，不再被误判 `timed_out`。
- **Doctor 临时文件清理**：`storageDirCheck` 在 `finally` 无条件 `remove(p).catch(()=>{})`，覆盖写入部分成功后抛错路径。
- 用例见 `tests/hardening-ops.test.mjs` 第 1、5 项。
