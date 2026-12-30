---
title: ADR-015 DSH GitHub 更新预检超时与连接韧性策略
doc_id: adr-015
status: current
version: 0.10.0
updated: 2026-12-30
owner: pstack-plus-release
source_of_truth:
  - scripts/github-update-doctor.mjs
  - src/client/tabs/RepoTab.tsx
  - tests/github-update-doctor.test.mjs
  - docs/05-验证与交付/21-发布兼容与分支规范.md
derived_from:
  - arch-overview
  - release-guide
  - test-plan
---

# ADR-015：DSH GitHub 更新预检超时与连接韧性策略

- 状态：已采纳（v0.9.0 落地）
- 日期：2026-12-30
- 相关：FR-HOST-06、FR-UI-06、NFR-COMPAT-01、NFR-REL-03、21 发布兼容与分支规范、22 实施路线图与风险登记

## 1. 背景

DSH Desktop 从 `github:xuanyuanchumo/dsh-pstack-plus` 安装的副本点击更新时失败，错误为：

```text
更新失败: dsh-pstack-plus — dsh: connection to github.com timed out after 20000ms
```

界面提示说明宿主在 pnpm 启动前先检查 GitHub 连通性，若 5 秒内未连上就放弃安装，profile 没有改动，并建议手动运行 `git ls-remote` 或在 `cordis.yml` 的 plugin-manager 配置中调大 `githubConnectionTimeoutMs`。

本机 DSH `0.3.0-rc.5` 实装（`@deepseek-ai/dsh-plugin-manager` 的 `src/index.ts` 与 `src/github-connection.ts`）显示：

1. `githubConnectionTimeoutMs` 的 schema 默认值为 **5000ms**（`min(1000)`），用户 profile 的 `cordis.patch.yml` 可在 `id: plugin-manager` 的 `config` 中覆盖。
2. 安装/更新 Git 源前，宿主执行与 pnpm 无关的只读预检：`git -c credential.helper= ls-remote -- <repository> HEAD`；环境被清理为 `LC_ALL=C`、`GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=""`、`SSH_ASKPASS=""`、`SSH_ASKPASS_REQUIRE=never`，超时后强杀子进程树。
3. 只有预检被判定为 `network` 或 `timeout` 时才中止安装并写入日志；此时 pnpm 不会启动。
4. `updateBundle` 在宿主具备 HMR 时先移除旧版本、再安装目标版本，失败后再尝试恢复旧版本；若目标与恢复都遇到同一网络故障，profile 可能暂时缺少该插件依赖（本次本机观测到 `dsh-pstack-plus` 依赖与 `node_modules/dsh-pstack-plus` 被移除，需要网络修复后重装）。

## 2. 实测定位（2026-12-30，本机 Windows）

| 检查 | 结果 |
| --- | --- |
| 用户 profile 配置 | `C:\Users\86156\.dsh\profiles\desktop\cordis.patch.yml` 已设置 `plugin-manager.config.githubConnectionTimeoutMs: 20000` |
| 宿主预检日志 | `.plugin-manager/logs/github-connection-yyd9bP/git.log` 记录 `dsh: connection to github.com timed out after 20000ms` |
| 宿主等价 HTTPS 预检（无 `.git`） | `git -c credential.helper= ls-remote -- https://github.com/xuanyuanchumo/dsh-pstack-plus HEAD` 约 21.3s 后失败：`Failed to connect to github.com port 443 ... Couldn't connect to server` |
| 宿主等价 HTTPS 预检（带 `.git`） | 约 20.7s 后失败：`Recv failure: Connection was reset` |
| 同一 HTTPS 预检短时复测 | 曾以 2.16s 成功返回 `HEAD=5c0d457...`，证明问题是 `github.com:443` 链路抖动而非固定阈值不足 |
| 后续操作日志 | `operation-qolMmC/pnpm.log`：宿主预检通过后，pnpm 自身的 Git fetch 仍以 `ETIMEDOUT` / `ECONNRESET` 失败——**预检和 pnpm 拉取两段都走 GitHub HTTPS，必须同时修复传输** |
| SSH 443 连通性 | `ssh -p 443 -T git@ssh.github.com` 返回 `Hi xuanyuanchumo! You've successfully authenticated` |
| SSH 443 重写后宿主等价预检 | 将仓库 HTTPS URL（两种形态）重写到 `ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git` 后，无 `.git` 5.19s、带 `.git` 5.47s 均成功 |
| 用户 profile 的 allowBuilds | `pnpm-workspace.yaml` 存在非布尔占位值 `...: set this to true or false`，会导致 pnpm 构建授权校验失败 |

结论：**这不是 20s 上限太小单点导致，而是本机到 `github.com:443` 的 HTTPS Git 传输不稳定**。调大 `githubConnectionTimeoutMs` 只能缓解慢连接，不能修复连接重置/不可达；可靠修复需要替换传输（SSH 443 重写或代理）或改用不经过 Git 源的预构建 Release tarball。

## 3. 决策

### 3.1 不修改宿主插件管理器，不绕过宿主预检

插件自身不能改变宿主对 `github:` 源的 `git ls-remote` 预检。本插件不尝试在运行时 hook 或篡改宿主 `plugin-manager`，也不在插件内静默修改用户 profile / 全局 git 配置。

### 3.2 推荐更新路径：预构建 Release tarball（URL 源）

对普通用户与不稳定网络，首选重新安装预构建包：

```powershell
dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz
```

tarball 属于 URL 源而非 Git 源：`checkGithubConnection` 仅对 `spec.kind === 'git'` 执行，因此不触发 Git 预检，也不要求 pnpm 构建授权；包内已含 `dist/` 与 `skills/dist/`。

### 3.3 `github:` 源码更新的三层修复

1. **调大预检上限**：在 profile 的 `cordis.patch.yml` 中设置 `plugin-manager.config.githubConnectionTimeoutMs: 20000`（或 30000）。用户本机已配置 20000。
2. **修复 Git 传输**（HTTPS 抖动而 SSH 443 可用时，二选一）：
   - 为 git 配置可用代理/TLS 后端；或
   - 将本仓库 HTTPS URL 重写到 `ssh.github.com:443`（同时覆盖不带/带 `.git` 两种形态）：

```powershell
git config --global url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf "https://github.com/xuanyuanchumo/dsh-pstack-plus.git"
git config --global --add url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf "https://github.com/xuanyuanchumo/dsh-pstack-plus"
```

   该重写同时作用于宿主预检和 pnpm 拉取（两者都通过 git 读取全局配置）。验证：`git ls-remote https://github.com/xuanyuanchumo/dsh-pstack-plus HEAD` 应返回 HEAD 提交。
3. **修复构建授权**：`github:` 源码更新会在新提交上运行 `prepare`，pnpm 要求 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 给出精确布尔值 `true`（主机 UI 会请求批准待授权构建）；占位字符串 `set this to true or false` 必须改为 `true` 或删除后按 pnpm 提示重建键。

### 3.4 失败后的恢复

若更新在移除旧版本后失败，先完成 3.2 或 3.3 的传输修复，再执行：

- 预构建包更新命令；或
- 在 DSH Desktop 插件页重新执行安装/更新，确认 profile 的 `package.json` 恢复 `dsh-pstack-plus` 依赖且 `dsh-plugin.json` 版本为目标版本。

### 3.5 插件侧用户体验与诊断闭环

1. **仓库信息页新增「更新与 GitHub 超时排障」静态卡片**（zh/en 双语、零网络请求、零凭据读取）：给出预构建包更新命令、`githubConnectionTimeoutMs` 配置片段、SSH 443 重写命令与诊断命令。
2. **新增只读诊断脚本 `scripts/github-update-doctor.mjs`**（`npm run host:github-doctor -- --profile desktop`）：
   - 解析 profile `cordis.patch.yml` / `cordis.yml` 中的 `githubConnectionTimeoutMs`，展示生效值与来源；
   - 读取 profile `package.json` 与 `node_modules/dsh-pstack-plus/package.json` 展示依赖 spec 与已安装版本；
   - 检测 `pnpm-workspace.yaml` 中 `allowBuilds` 的非布尔占位符并给出行号；
   - 检查全局 git `url.*.insteadOf` 是否匹配本仓库；
   - 默认执行宿主等价预检（`--offline` 可跳过；超时取生效值或 `--timeout-ms`），失败时追加 SSH 443 直连探测；
   - 以 `--json` 输出可机读报告；退出码 0 表示 profile 正常且预检通过，1 表示需要修复，2 表示参数错误；脚本不写任何文件。
3. **真机冒烟断言**：隔离宿主安装后的插件客户端 bundle 必须包含更新排障标记（`githubConnectionTimeoutMs`、`ssh.github.com:443`、`github-update-doctor.mjs`）。

## 4. 安全、隐私与性能

- 诊断脚本只执行只读 git 命令并读取 profile 文本文件；不打印令牌/凭据，输出错误截断为最后两行（≤300 字符），不修改全局配置或 profile。
- 客户端卡片全部为编译期静态文案，不发网络请求、不读取本机凭据；新增文案进入 zh/en 字典并保持在 bundle 预算内。
- SSH 443 重写是用户显式执行的全局 git 配置操作，文档给出撤销方式（`git config --global --unset-all url."ssh://git@ssh.github.com:443/xuanyuanchumo/dsh-pstack-plus.git".insteadOf`）。

## 5. 后果

- 正面：用户能快速区分“超时上限不足”与“GitHub HTTPS 链路不可用”；预构建 tarball 提供免 Git 源更新通道；诊断脚本可预测宿主预检结果并发现 allowBuilds 占位符；文档不再只建议“调大超时”。
- 约束：`github:` 源码更新的预检始终属于宿主行为，插件无法代为绕过；每次源码更新到新提交仍可能需要批准构建脚本；SSH 443 依赖用户已有可用 GitHub SSH 密钥。
- 验证：单元测试覆盖超时解析、占位符检测、URL 重写识别与离线 CLI 报告；`npm run verify` 与真机 `host:smoke` / `host:github` 作为发布门禁，证据记入 22 路线图与 CHANGELOG。