/** 无上界语义版本比较（仅用于宿主下界探测，不限制宿主上界）。 */
export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  pre: (number | string)[]
  raw: string
}

export function parseVersion(input: string): ParsedVersion | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(input).trim())
  if (!m) return null
  const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre, raw: input.trim() }
}

function cmpPre(a: (number | string)[], b: (number | string)[]): number {
  if (!a.length && !b.length) return 0
  if (!a.length) return 1 // 正式版 > 预发布
  if (!b.length) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x < y ? -1 : 1
      continue
    }
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  return cmpPre(pa.pre, pb.pre)
}

/** null 表示版本字符串不可解析（调用方按 warn 处理，不误拒）。 */
export function isAtLeast(version: string, floor: string): boolean | null {
  const c = compareVersions(version, floor)
  return c === null ? null : c >= 0
}
