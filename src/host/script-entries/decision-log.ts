/**
 * decision-log 脚本入口（由 ScriptService 通过 node 直接运行，不经 shell）：
 *   node decision-log.js <fileAbs> <phase> <decision> <why> <evidence> <result>
 * 行为：向 scratch 下的 TSV 追加一行；字段清洗（去 tab/换行/控制字符、限长）、防电子表格公式注入
 * （以 = + - @ 开头的单元格前置单引号）、首次写表头、2MiB 轮转（保留 .1）、输出单行 JSON 摘要。
 * 防路径逃逸：若设置 PSTACK_SCRATCH_DIR，则 fileAbs 必须位于该目录内。
 */
import { promises as fs } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { stat } from 'node:fs/promises'

const HEADER = 'timestamp\tphase\tdecision\twhy\tevidence\tresult\n'
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FIELD_CHARS = 1000

function sanitizeCell(input: string): string {
  let s = String(input ?? '')
    // eslint-disable-next-line no-control-regex -- 清洗 TSV 字段中的控制字符（防日志注入）是明确安全需求
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > MAX_FIELD_CHARS) s = s.slice(0, MAX_FIELD_CHARS - 1) + '…'
  // 防电子表格公式注入：以公式引导字符开头的单元格前置单引号
  if (/^[=+\-@]/.test(s)) s = "'" + s
  return s
}

function output(obj: Record<string, unknown>, code = 0): never {
  process.stdout.write(JSON.stringify(obj) + '\n')
  process.exit(code)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.length < 6)
    output({ ok: false, code: 'PSTACK_SCRIPT_ARG_INVALID', message: '用法：<fileAbs> <phase> <decision> <why> <evidence> <result>' }, 2)
  const [fileArg, phase, decision, why, evidence, result] = argv
  const fileAbs = resolve(fileArg)
  if (!fileAbs || !fileArg) output({ ok: false, code: 'PSTACK_SCRIPT_ARG_INVALID', message: '缺少日志文件路径' }, 2)
  const scratchEnv = process.env.PSTACK_SCRATCH_DIR
  if (scratchEnv) {
    const root = resolve(scratchEnv)
    if (fileAbs !== root && !fileAbs.startsWith(root + sep)) {
      output({ ok: false, code: 'PSTACK_SCRIPT_CWD_DENIED', message: '日志文件必须位于会话 scratch 目录内' }, 2)
    }
  }
  const cells = [phase, decision, why, evidence, result].map(sanitizeCell)
  if (!cells[0] || !cells[1]) output({ ok: false, code: 'PSTACK_SCRIPT_ARG_INVALID', message: 'phase 与 decision 不能为空' }, 2)
  await fs.mkdir(dirname(fileAbs), { recursive: true })
  let exists = false
  let size = 0
  try {
    const st = await stat(fileAbs)
    exists = st.isFile()
    size = st.size
  } catch {
    exists = false
  }
  if (!exists) {
    const header =
      typeof process.env.PSTACK_DECISION_HEADER === 'string' && process.env.PSTACK_DECISION_HEADER
        ? sanitizeCell(process.env.PSTACK_DECISION_HEADER) + '\n'
        : HEADER
    await fs.writeFile(fileAbs, header, { encoding: 'utf8', mode: 0o600 })
    size = Buffer.byteLength(header, 'utf8')
  }
  const line = [new Date().toISOString(), ...cells].join('\t') + '\n'
  const incoming = Buffer.byteLength(line, 'utf8')
  if (size > 0 && size + incoming > MAX_FILE_BYTES) {
    // 简单轮转：旧文件改名 .1（覆盖更旧备份），随后重写表头
    await fs.rename(fileAbs, `${fileAbs}.1`).catch(() => {})
    await fs.writeFile(fileAbs, HEADER, { encoding: 'utf8', mode: 0o600 })
    size = Buffer.byteLength(HEADER, 'utf8')
  }
  await fs.appendFile(fileAbs, line, { encoding: 'utf8', mode: 0o600 })
  output({ ok: true, file: fileAbs, bytes: size + incoming, rows: 1 })
}

main().catch((e: unknown) => {
  output({ ok: false, code: 'PSTACK_SCRIPT_FAILED', message: e instanceof Error ? e.message : String(e) }, 1)
})
