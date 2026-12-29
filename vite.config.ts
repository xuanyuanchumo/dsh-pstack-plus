import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite-plus'
import { dshClientBundlePlugin } from './scripts/lib/vite-dsh-client.mjs'

/**
 * 统一配置：Vite（客户端 ModuleLoader bundle）、Vitest（沙箱/契约/React 组件测试）、Vite+（lint/format/check/run 任务）。
 * 宿主插件不依赖浏览器 dev server；`vp build` 与 `scripts/build-client.mjs --check` 共用此配置。
 */
export default defineConfig({
  plugins: [
    react({ jsxRuntime: 'classic' }),
    dshClientBundlePlugin(),
  ],
  build: {
    target: 'es2020',
    outDir: 'dist',
    emptyOutDir: false,
    cssCodeSplit: false,
    cssMinify: false,
    minify: true,
    sourcemap: false,
    lib: {
      entry: 'src/client/index.tsx',
      formats: ['cjs'],
      fileName: () => 'client.core.cjs',
    },
    rollupOptions: {
      external: ['react'],
      output: { exports: 'named' },
    },
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx,mjs}'],
    environment: 'node',
    passWithNoTests: false,
    restoreMocks: true,
    testTimeout: 15000,
    hookTimeout: 15000,
  },
  lint: {
    ignorePatterns: ['dist/**', 'skills/**', 'docs/**', 'node_modules/**'],
    options: { typeAware: true, typeCheck: true },
    rules: {
      'no-console': 'off',
      'no-debugger': 'error',
      'no-constant-binary-expression': 'error',
      'typescript/unbound-method': 'off',
      'typescript/require-array-sort-compare': 'off',
    },
  },
  fmt: {
    ignorePatterns: ['dist/**', 'skills/**', 'docs/**', 'node_modules/**', 'package-lock.json', '*.md'],
    semi: false,
    singleQuote: true,
    printWidth: 140,
  },
  check: {
    fmt: false,
    lint: true,
  },
  run: {
    tasks: {
      verify: {
        command: 'npm run verify',
      },
      smoke: {
        command: 'npm run host:smoke',
      },
    },
  },
})
