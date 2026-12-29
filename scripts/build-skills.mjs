#!/usr/bin/env node
/**
 * 构建技能 dist：skills/upstream + transform-rules.json → skills/dist + upstream.lock.json。
 * 失败条件：缺少 SKILL.md、禁止令牌残留、策略违规（modelInvocable 只能是 setup-pstack）、锚点/大小越界。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileAll } from './lib/skills-engine.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'skills', 'dist')

export function buildSkills() {
  const { manifest, report, files, lock } = compileAll(ROOT)
  const errors = []
  if (files.size === 0) errors.push('没有生成任何文件')
  if (manifest.counts.skills !== 60) errors.push(`技能数量应为 60，实际 ${manifest.counts.skills}`)
  const modelInvocable = manifest.skills.filter((s) => s.invocation.modelInvocable).map((s) => s.name)
  if (modelInvocable.length !== 1 || modelInvocable[0] !== 'setup-pstack') {
    errors.push(`modelInvocable 策略违规：${JSON.stringify(modelInvocable)}`)
  }
  if (manifest.counts.playbooks < 22) errors.push(`playbook 数量不足：${manifest.counts.playbooks}`)
  if (manifest.counts.agents < 2) errors.push(`agent persona 数量不足：${manifest.counts.agents}`)
  if (report.forbidden.length) {
    for (const f of report.forbidden) errors.push(`禁止令牌残留 ${f.file}: ${f.hits.map((h) => h.token).join(', ')}`)
  }
  if (errors.length) {
    console.error('[build-skills] FAILED')
    for (const e of errors) console.error('  - ' + e)
    process.exit(1)
  }
  rmSync(DIST, { recursive: true, force: true })
  for (const [rel, buf] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const dest = join(DIST, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, buf)
  }
  writeFileSync(join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(DIST, 'transform-report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(ROOT, 'skills', 'upstream.lock.json'), JSON.stringify(lock, null, 2) + '\n')
  return { manifest, report, lock }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { manifest, report } = buildSkills()
  const c = manifest.counts
  console.log(
    `[build-skills] OK skills=${c.skills} agents=${c.agents} playbooks=${c.playbooks} ` +
      `modelInvocable=${c.modelInvocable} compiledHash=${manifest.compiledHash.slice(0, 12)}`,
  )
  console.log(`[build-skills] rule hits: ${report.files.length} files transformed; forbidden=0`)
}
