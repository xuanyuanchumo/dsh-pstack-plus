---
title: ADR-013 GitHub 源码安装 prepare 契约与预构建 Release 资产策略
doc_id: adr-013
status: current
version: 0.11.0
updated: 2026-12-30
owner: pstack-plus-release
source_of_truth:
  - scripts/prepare-git-install.mjs
  - scripts/pack-release.mjs
  - scripts/host-github-smoke.mjs
  - scripts/host-smoke.mjs
  - package.json
derived_from:
  - arch-overview
  - release-guide
  - test-plan
---

# ADR-013：GitHub 源码安装 prepare 契约与预构建 Release 资产策略

- 状态：已采纳（v0.7.0 落地）
- 日期：2026-12-29
- 相关：FR-HOST-06、NFR-COMPAT-01、NFR-SEC-03、NFR-REL-03、21 发布兼容与分支规范、20 测试策略与验收门禁

## 1. 背景

DSH Desktop/CLI 的插件安装由 `dsh plugin --profile <name> add <spec>` 驱动内置 pnpm。用户要求 **DSH 宿主桌面端能直接从 GitHub 安装本插件**，但存在两类现实障碍：

1. `github:owner/repo#ref` 会拉取源码；pnpm 不会对 git 依赖自动运行构建，除非包自身提供自包含 `prepare`，且 pnpm ≥10 默认阻止 git 依赖的 `prepare`，需在 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 写入精确键后重跑。
2. 本机未登录 npm registry，无法通过 `dsh-pstack-plus@version` 的 npm 路径安装；同时部分网络环境下 git 直连 `github.com` 443 不稳定，而 GitHub Release 资产可经 HTTPS 下载。

## 2. 决策

### 2.1 两条 GitHub 安装路径并行

| 路径 | 用户命令 | 是否需要 build 授权 | 适用场景 |
| --- | --- | --- | --- |
| **A. 预构建 Release tarball（推荐）** | `dsh plugin --profile desktop add https://github.com/xuanyuanchumo/dsh-pstack-plus/releases/latest/download/dsh-pstack-plus.tgz` | 否（包内已含 `dist/`、`skills/dist/`） | DSH Desktop/CLI 常规安装、无 npm 凭据、免本地构建 |
| **B. 固定版本源码** | `dsh plugin --profile desktop add github:xuanyuanchumo/dsh-pstack-plus#v0.7.0` | 是（`allowBuilds` 允许 `dsh-pstack-plus`） | 审计源码、追踪提交、无可下载 tarball 时 |

`gh` CLI 可用时也可 `gh release download v0.7.0 -R xuanyuanchumo/dsh-pstack-plus -p dsh-pstack-plus-0.7.0.tgz` 下载后执行 `dsh plugin --profile desktop add ./dsh-pstack-plus-0.7.0.tgz`。

### 2.2 自包含 `prepare` 契约

- `package.json` 增加 `"prepare": "node scripts/prepare-git-install.mjs"`。
- `scripts/prepare-git-install.mjs` 仅依赖包内脚本与 `devDependencies`，顺序执行：`skills`（`node scripts/build-skills.mjs`）→ `host`（`node node_modules/typescript/bin/tsc -p tsconfig.json`）→ `client`（`node node_modules/vite-plus/bin/vp build`）。
- 提供 `--plan` 只读输出 `{root,steps,outputs}`（不写盘），供测试与排障；构建完成后校验 `dist/host/index.js`、`dist/client.js`、`skills/dist/manifest.json` 存在。
- 缺失 `typescript`/`vite-plus` 等 devDependencies 时给出明确中文提示与替代方案（改用预构建 tarball），不静默失败。
- 该脚本不读取凭据、不发网络请求（除从 registry 安装 devDependencies 的外部行为外）。

### 2.3 预构建 Release 资产与校验

- `scripts/pack-release.mjs` 使用 `npm pack`（经 Node 直接调用 `npm-cli.js`，规避 Windows `.cmd` `EINVAL`）触发 `prepare` 构建并校验 tarball 必备条目（`package/package.json`、`package/dsh-plugin.json`、`package/cordis.patch.yml`、`package/dist/host/index.js`、`package/dist/client.js`、`package/skills/dist/manifest.json`）。
- 产物：版本化 `dsh-pstack-plus-<version>.tgz`、稳定别名 `dsh-pstack-plus.tgz`（供 `releases/latest/download/...` 永久链接）与 `SHA256SUMS`；`--out` 默认 `tests/artifacts/release`（不入库）。
- `verify:pack` 纳入 `npm run verify`，每次门禁都验证 tarball 契约，防止 `files` 白名单或构建输出漂移。
- 发布流水线：push `main` + annotated tag `vX.Y.Z` → `gh release create vX.Y.Z` → `gh release upload vX.Y.Z <tgz> <alias> SHA256SUMS` → 执行 `npm run host:github`。

### 2.4 真机安装验证入口

- `scripts/host-smoke.mjs` 扩展 `--install <spec>`（远程 URL、`github:`、`git+...` 或本地 `.tgz`/目录）与 `--allow-build <pnpm-key>`（向隔离 profile 的 `pnpm-workspace.yaml` 追加 `allowBuilds` 精确键）；本地 `file:` 安装才要求本地 `dist` 存在，远程/预构建包直接由宿主安装后验证。
- `scripts/host-github-smoke.mjs`（`npm run host:github`）默认根据 `package.json` 版本与 `repository.url` 推导 Release tarball URL，可用 `PSTACK_GITHUB_SPEC` 覆盖为本地 tgz 或 `github:...#vX.Y.Z`。
- `host-smoke` 继续校验 `summary.plugin.repository.releaseTarballUrl`、客户端 bundle 含稳定 tarball 链接与 `noopener noreferrer`、全部 doctor/API/storage/Typert Remote 断言。

### 2.5 仓库页与文档同步

- `summary.plugin.repository` 增加可选 `releaseTarballUrl`；仓库信息页新增「从 GitHub 安装」卡片，展示两种命令与 `allowBuilds` 提示，文案全部 zh/en 双语（zh/en 各 158 键）。
- README、CHANGELOG、`docs/05-验证与交付/{20,21,22}` 与文档中心同步 0.7.0 事实，明确 npm registry 发布仍受凭据阻塞、不虚报已上架。

## 3. 后果

- 正面：DSH Desktop/CLI 可在无 npm 账号、无本地构建权限下用一条命令从 GitHub Release 安装；需要源码构建的用户有固定版本 + `allowBuilds` 明确路径；tarball 契约进入 `verify` 与真机冒烟双重门禁。
- 约束：`github:` 路径依赖本机可访问 `github.com` 与 pnpm 构建授权，本地验证用 `git+file://` 等价路径替代并在文档中如实标注；预构建 tarball 仍需与源码版本同批构建并校验 SHA256。
- 风险与缓解：GitHub Release 资产若被覆盖会导致已发布版本内容漂移——规范要求同一版本资产只上传一次，修订必须发布新版本；`prepare` 显式列出三步并校验产物，缺依赖时报错可诊断。
