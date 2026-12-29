#!/usr/bin/env node
/**
 * Git/GitHub 源码安装的 prepare 入口：pnpm 在安装 git 依赖后调用。
 * 仅依赖包自身依赖与仓库内源码（不假设 monorepo checkout），按顺序构建：
 * 1) 技能适配编译；2) Host tsc；3) 客户端 vp build。
 * 不执行类型检查以外的测试/联网操作；任一步失败即以非零退出。
 */
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const VP = join(ROOT, 'node_modules', 'vite-plus', 'bin', 'vp')
const STEPS = [
  { label: 'skills', script: join(ROOT, 'scripts', 'build-skills.mjs'), args: [join(ROOT, 'scripts', 'build-skills.mjs')] },
  { label: 'host', script: TSC, args: [TSC, '-p', 'tsconfig.json'] },
  { label: 'client', script: VP, args: [VP, 'build'] },
]
const OUTPUTS = ['dist/host/index.js', 'dist/client.js', 'skills/dist/manifest.json']

function runStep(step) {
  console.log(`[prepare] ${step.label}: ${step.args.map((a) => a.replace(ROOT, '.')).join(' ')}`)
  const r = spawnSync(process.execPath, step.args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, PSTACK_PREPARE: '1' },
  })
  if (r.error) {
    console.error(`[prepare] ${step.label} 启动失败: ${r.error.message}`)
    process.exit(1)
  }
  if (r.status !== 0) {
    console.error(`[prepare] ${step.label} 失败（exit=${r.status ?? 'signal'}）`)
    process.exit(r.status ?? 1)
  }
}

function main() {
  if (process.argv.includes('--plan')) {
    console.log(JSON.stringify({ root: ROOT, steps: STEPS.map((s) => s.label), outputs: OUTPUTS }))
    return
  }
  const missing = [
    ['node_modules/typescript/bin/tsc', TSC],
    ['node_modules/vite-plus/bin/vp', VP],
  ].filter(([, p]) => !existsSync(p))
  if (missing.length > 0) {
    console.error(
      `[prepare] 缺少构建依赖：${missing.map(([n]) => n).join(', ')}。` +
        ' GitHub 源码安装需要完整 devDependencies（pnpm allowBuilds 授权后会自动安装）；' +
        '可重试，或改用 GitHub Release 预构建 tarball（无需构建授权）。',
    )
    process.exit(1)
  }
  for (const step of STEPS) runStep(step)
  const absent = OUTPUTS.filter((o) => !existsSync(join(ROOT, o)))
  if (absent.length > 0) {
    console.error(`[prepare] 构建后缺少产物：${absent.join(', ')}`)
    process.exit(1)
  }
  console.log(`[prepare] OK: ${OUTPUTS.join(', ')}`)
}

main()
