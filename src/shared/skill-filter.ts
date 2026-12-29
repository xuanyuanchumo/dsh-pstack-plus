/** 技能列表纯过滤（客户端 UI 与 L7 搜索基准共用；无 DOM 依赖）。 */
export interface FilterableSkill {
  name: string
  description: string
  category: string
  modelInvocable: boolean
}

/** 按查询词（名称/描述/分类，大小写不敏感）与 modelOnly 过滤，保持原顺序。 */
export function filterSkills<T extends FilterableSkill>(list: readonly T[], query: string, modelOnly: boolean): T[] {
  const q = query.trim().toLowerCase()
  if (!q && !modelOnly) return [...list]
  return list.filter((s) => {
    if (modelOnly && !s.modelInvocable) return false
    if (!q) return true
    return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || s.category.toLowerCase().includes(q)
  })
}
