/** 纯路径工具（零 Node 内建，供 domain/app 使用；真实文件系统访问仍由 host FilePort 完成）。 */

export function isAbsolutePath(p: string): boolean {
  return typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'))
}

function styleOf(base: string): '\\' | '/' {
  return base.includes('\\') || /^[A-Za-z]:/.test(base) ? '\\' : '/'
}

/** 解析并规范化路径（语义对齐 node:path.resolve 的常用子集；支持 Windows 盘符与 POSIX）。 */
export function resolvePathPure(base: string, ...parts: string[]): string {
  const sep = styleOf(base)
  const toPosix = (s: string): string => s.replaceAll('\\', '/')
  let combined = toPosix(base)
  for (const raw of parts) {
    if (raw === undefined || raw === null) continue
    const p = toPosix(String(raw))
    if (!p) continue
    combined = isAbsolutePath(p) ? p : `${combined.replace(/\/+$/, '')}/${p}`
  }
  let drive = ''
  let rest = combined
  const dm = /^([A-Za-z]):\//.exec(combined)
  if (dm) {
    drive = `${dm[1]}:`
    rest = combined.slice(3)
  } else if (combined.startsWith('//')) {
    rest = combined.slice(2)
  }
  const leading = combined.startsWith('/') || drive ? '/' : ''
  const segs: string[] = []
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (segs.length && segs[segs.length - 1] !== '..') segs.pop()
      else if (!drive && !leading) segs.push('..')
      continue
    }
    segs.push(seg)
  }
  let out = drive + leading + segs.join('/')
  if (!out) out = leading || '.'
  if (out.length > 1 && out.endsWith('/') && !/^[A-Za-z]:\/$/.test(out)) out = out.slice(0, -1)
  return sep === '\\' ? out.replaceAll('/', '\\') : out
}

export function pathSepOf(p: string): '\\' | '/' {
  return styleOf(p)
}

export function isInsideOrEqual(baseAbs: string, candidateAbs: string): boolean {
  const sep = styleOf(baseAbs)
  const base = resolvePathPure(baseAbs)
  const cand = resolvePathPure(candidateAbs)
  return cand === base || cand.startsWith(base + sep)
}
