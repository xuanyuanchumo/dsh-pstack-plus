#!/usr/bin/env node
/**
 * 客户端构建器：通过 Vite（Rolldown）构建 React TSX 库产物，再由 dshClientBundlePlugin 包装为宿主 ModuleLoader classic bundle（dist/client.js）。
 * - 配置来自根目录 vite.config.ts；React 外部化由宿主 factory(require) 提供
 * - CSS 走 Vite 管线提取后放入 ModuleLoader meta.stylesheets，由宿主统一安装/热更新替换
 * - Vite+ 提供统一 CLI（vp build / vp test / vp check）；本脚本负责确定性 --check 与字节统计
 * 用法：node scripts/build-client.mjs [--check]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite-plus'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_FILE = join(ROOT, 'dist', 'client.js')
const CONFIG_FILE = join(ROOT, 'vite.config.ts')

export async function buildClientBundle() {
  const result = await build({
    root: ROOT,
    configFile: CONFIG_FILE,
    logLevel: 'silent',
    build: { write: false },
  })
  const outputs = Array.isArray(result) ? result.flatMap((r) => r.output ?? []) : (result.output ?? [])
  const asset = outputs.find((x) => x.type === 'asset' && x.fileName === 'client.js')
  if (!asset) throw new Error('[build-client] Vite 未产出 dist/client.js（检查 dshClientBundlePlugin）')
  const bundle = typeof asset.source === 'string' ? asset.source : Buffer.from(asset.source).toString('utf8')
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const header = /\/\* version: [^|]+ \| code: (\d+) \| css: (\d+) \|/.exec(bundle)
  const codeBytes = header ? Number(header[1]) : 0
  const cssBytes = header ? Number(header[2]) : 0
  return { bundle, version: String(version), codeBytes, cssBytes }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const check = process.argv.includes('--check')
  const { bundle, version, codeBytes, cssBytes } = await buildClientBundle()
  const bytes = Buffer.byteLength(bundle, 'utf8')
  if (check) {
    const current = existsSync(OUT_FILE) ? readFileSync(OUT_FILE, 'utf8') : ''
    if (current !== bundle) {
      console.error(
        `[build-client] dist/client.js is stale (expected ${bytes} bytes, found ${Buffer.byteLength(current, 'utf8')} bytes). Run: npm run build:client`,
      )
      process.exit(1)
    }
    console.log(`[build-client] OK dist/client.js up to date (${bytes} bytes, code ${codeBytes}, css ${cssBytes}, v${version})`)
  } else {
    mkdirSync(dirname(OUT_FILE), { recursive: true })
    writeFileSync(OUT_FILE, bundle)
    console.log(`[build-client] wrote dist/client.js (${bytes} bytes, code ${codeBytes}, css ${cssBytes}, v${version})`)
  }
}
