#!/usr/bin/env node
/** 客户端 i18n 门禁：zh/en 键集合一致、无空值、组件中 t('key') 引用的键必须存在。 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const I18N = join(ROOT, 'src', 'client', 'i18n.ts')

function keysOf(src, name) {
  const start = src.indexOf(`const ${name}`)
  if (start < 0) throw new Error(`i18n: block ${name} not found`)
  const open = src.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const block = src.slice(open + 1, end)
  const keys = new Map()
  for (const m of block.matchAll(/(?:^|[\n,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(['"])((?:\\.|(?!\2).)*)\2/g)) {
    keys.set(m[1], m[3].trim())
  }
  return keys
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) walk(abs, out)
    else if (/\.(ts|tsx)$/.test(name) && abs !== I18N) out.push(abs)
  }
  return out
}

export function checkI18n() {
  const src = readFileSync(I18N, 'utf8')
  const zh = keysOf(src, 'zh')
  const en = keysOf(src, 'en')
  const errors = []
  for (const [k, v] of zh) if (!v) errors.push(`zh.empty: ${k}`)
  for (const k of zh.keys()) if (!en.has(k)) errors.push(`en.missing: ${k}`)
  for (const k of en.keys()) if (!zh.has(k)) errors.push(`zh.missing: ${k}`)
  for (const [k, v] of en) if (!v) errors.push(`en.empty: ${k}`)
  const used = new Set()
  for (const file of walk(join(ROOT, 'src', 'client'))) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/\bt\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)/g)) {
      used.add(m[1])
      if (!zh.has(m[1])) errors.push(`usage.missing: ${m[1]} (${file.slice(ROOT.length + 1)})`)
    }
  }
  return { errors, stats: { zh: zh.size, en: en.size, used: used.size } }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { errors, stats } = checkI18n()
  if (errors.length) {
    for (const e of errors) console.error(`[check-i18n] ERROR ${e}`)
    console.error(`[check-i18n] FAILED errors=${errors.length}`)
    process.exit(1)
  }
  console.log(`[check-i18n] OK zh=${stats.zh} en=${stats.en} used=${stats.used} errors=0`)
}
