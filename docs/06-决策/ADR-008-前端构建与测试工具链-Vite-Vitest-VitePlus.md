---
title: ADR-008 前端构建与测试工具链（Vite / Vitest / Vite+ / React）
doc_id: adr-008-toolchain
status: current
version: 0.11.0
updated: 2026-12-30
owner: pstack-plus-architecture
source_of_truth:
  - package.json
  - vite.config.ts
  - scripts/build-client.mjs
  - scripts/lib/vite-dsh-client.mjs
  - scripts/perf-baseline.mjs
derived_from:
  - arch-overview
---

# ADR-008：前端构建与测试工具链（Vite / Vitest / Vite+ / React）

- 状态：已采纳（v0.4.0 落地）
- 日期：2026-12-29
- 相关：ADR-007、11 总体架构、16 客户端 UI、18 性能预算、20 测试策略、21 发布规范

## 1. 背景

0.3.0 的客户端构建使用自写 `scripts/build-client.mjs` + esbuild 单文件打包并手动拼接 CSS；测试使用 `node --test`（`node:test`）与手写断言。该方案虽零依赖、产物可控，但存在四个工程问题：

1. **工具链割裂**：TSX 转换、CSS 处理、产物包装、测试、lint/类型检查各自为政，缺少统一配置与类型感知静态检查。
2. **测试能力不足**：`node:test` 无 DOM 环境与组件测试生态，客户端 4 个插槽只验证了 bundle 注册字符串，未验证 React 组件交互、竞态与卸载中止。
3. **前端规范滞后**：未使用 React 官方 Vite 插件与 Vitest 组件测试，未接入 Vite+ 统一 CLI/检查；新增 lint 规则后无法用同一套命令在提交前执行。
4. **性能基线缺失**：bundle 大小仅做 512 KB 粗门禁，未记录 gzip/CSS 基线与 15% 回归阈值（设计文档 NFR-TEST-02 要求）。

约束不变：插件客户端产物必须仍是宿主 `window.__ModuleLoader__.load` 可加载的 classic bundle；React 必须保持 external（由宿主 `factory(require)` 提供，不能重复打包）；CSS 必须走 `meta.stylesheets` 以便宿主统一安装和热更新；不引入后端运行时依赖、不改变 `/api/pstack-plus` 契约与宿主渲染路径。

## 2. 决策

采用 **TypeScript + React 18 + Vite（Rolldown）+ Vitest + Vite+** 统一开发工具链，保留 `tsc` 负责宿主侧 NodeNext 编译与客户端类型检查：

| 层 | 工具 | 职责 |
| --- | --- | --- |
| 语言/组件 | TypeScript 5.x、React 18（classic JSX runtime） | 客户端 TSX 与宿主 TS；React 由宿主注入，仅作为 devDependency 供类型与 jsdom 测试 |
| 构建 | Vite 8（`vite-plus` 内置 `@voidzero-dev/vite-plus-core`，Rolldown） + `@vitejs/plugin-react`（`jsxRuntime: 'classic'`） | `vite.config.ts` 定义库构建（CJS 入口 `src/client/index.tsx`、`external: ['react']`）；`scripts/lib/vite-dsh-client.mjs` 插件将 chunk + Vite CSS asset 包装为 `dist/client.js`，保持 `id: 'dsh-pstack-plus'`、`factory(require)`、`meta.stylesheets` 契约 |
| 测试 | Vitest 5.1.2（经 `vite-plus/test` 导入 API），jsdom + React Testing Library | 全部 18 个测试文件、78 项测试；`tests/client-component.test.tsx` 用 jsdom 真实渲染 `ModeToggle` / `SettingsSection` / `PanelApp`，覆盖加载/切换/取消/竞态/关闭/标签/错误态 |
| 统一 CLI | Vite+ 1.12（`vp build` / `vp test run` / `vp check --deny-warnings`） | `vite.config.ts` 内 `test`/`lint`/`fmt`/`check`/`run` 统一配置；`verify:lint` 启用 type-aware tsrs lint + 全量 typeCheck 且 0 warning 通过 |
| 类型检查 | `tsc -p tsconfig.json`（宿主 ESM）、`tsc -p tsconfig.client.json --noEmit`（客户端） | 保留严格的 NodeNext/bundler 类型门禁，不依赖打包器推断 |
| 构建确定性与性能基线 | `scripts/build-client.mjs --check`、`scripts/perf-baseline.mjs`、`tests/baselines/bundle-size.json` | 同配置内存构建比对 `dist/client.js`；记录 raw/gzip/code/CSS 字节，门禁 gzip ≤120 KB、CSS ≤25 KB 且相对基线增长 ≤15% |

### 2.1 关键实现约束

- **不破坏宿主契约**：Vite 库构建只生成中间 chunk，最终产物仍由 `dshClientBundlePlugin` 在 `generateBundle` 统一发射为单一 `dist/client.js`；插件删除 Vite 默认 chunk/CSS 资产，不暴露 hash 文件名；Vite 8 在 CSS asset 尾部注入的 `/*$vite$:1*/` 占位标记在包装前剥离。
- **CSS 走 Vite 管线**：`src/client/index.tsx` 显式 `import './styles.css'`，Vite 提取后写入 `meta.stylesheets['src/client/styles.css'].text()`；`cssMinify: false` 保留可读样式与既有热更新键名。
- **隔离宿主目录**：`emptyOutDir: false` 防止构建客户端时删除 `dist/host/**`；`vp build` 与 `node scripts/build-client.mjs` 共用 `vite.config.ts`，两次输出 SHA-256 一致。
- **React 外部化**：库构建 external `react`，`@vitejs/plugin-react` 使用 classic runtime（`React.createElement`），避免 `react/jsx-runtime` 需求；`createClient()` 不需要 React 参数，宿主 factory 仍接收并校验 `require('react')`。
- **统一检查入口**：`npm run verify` 固定顺序为 build（skills/host/`vp build`）→ static → client check+tsc → perf（bundle + runtime + UI）→ i18n → `vp check --deny-warnings` → `vp test run`；**0.5.0 起 `check.fmt: true`**，`vp fmt` 格式化 126+ 个代码/配置文件并纳入 `vp check` 全仓门禁（忽略 `dist/**`、`skills/**`、`docs/**`、`node_modules/**`、`package-lock.json`、`*.md`；`semi:false`、`singleQuote:true`、`printWidth:140`）。格式化后触发 6 个文件 >400 行硬门禁，已按职责拆分并通过边界校验。
- **Node 约束**：Vite+ 1.12 要求 Node `^22.18.0 || ^24.11.0 || >=26`；当前开发验证 Node 22.23.2，宿主实机 Node 24.22.3。`engines.node` 仍维持 `>=22.18.0`（运行时兼容），文档注明 Node 23 不在开发工具链支持范围。

## 3. 后果

**收益**

- 客户端 bundle 由 57,513 bytes 降至 55,519 bytes（code 36,406 + CSS 17,720），gzip 15,596 bytes；打包耗时约 45 ms（17 modules），由 Oxc/Rolldown 完成。
- 首次建立可复跑的性能基线 `tests/baselines/bundle-size.json`；`verify:perf` 在 CI/本地确定性执行，无计时抖动。
- 新增 8 个 React 组件测试（共 78 项），覆盖此前未测的 `conversation.input.left` / `settings.section` 交互、请求中止与跨会话竞态。
- `vp check --deny-warnings` 对 102 个文件、type-aware + typeCheck 全绿，修掉 `String(unknown)` 校验漏洞、`new Array`、自赋值、无意义 `void` 等告警，并在 `check-boundaries` 将 `vite.config.ts` 纳入扫描。
- 移除 esbuild 直接依赖，统一到 Vite 8 + Vite+ 生态，devDependencies 显式声明 `react`/`react-dom`/`@types/react-dom`/jsdom/Testing Library 仅供开发测试。

**代价与边界**

- devDependencies 增加（Vite+、Vitest、React、jsdom、Testing Library）；均不进入发布包（`files` 仅含 `dist`/`skills/dist` 等），不影响宿主运行时。
- 测试通过 `vite-plus/test` 导入 Vitest API，与直接 `import { test } from 'vitest'` 语义一致；`vp test` 使用 Vite+ 内置 Vitest 5.1.2。
- 全量计时类性能指标（apply/tool p95、内存、空闲 CPU、UI 首屏渲染）已在 0.5.0 通过 ADR-011 纳入 `verify:perf`（`tests/baselines/perf.json` 与 `tests/baselines/ui-perf.json`），本 ADR 保持确定性 bundle 预算与工具链口径。

## 4. 验证

- `npm run build`：skills 构建 + `tsc -p tsconfig.json` + `vp build` 通过。
- `npm run verify`：静态门禁 106 文件 0 error / 0 warning、文档 31 篇、客户端 55,519 bytes（gzip 15,596）、性能基线通过、i18n zh/en 各 69、`vp check --deny-warnings` 0 warning/0 error/0 type error、Vitest 18 文件 78/78。
- `node scripts/build-client.mjs --check` 与 `vp build` 输出 SHA-256 一致；`tests/client-slots.test.mjs` 仍通过宿主 ModuleLoader 契约断言（4 插槽 + 8 disposer + stylesheets）。
- 隔离真实宿主 `0.3.0-rc.5`：`host:probe --strict` 与 `host:smoke` 见 22 号文档 §0 验证记录。
