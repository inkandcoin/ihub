// Pure helpers for plugin -> host sub-navigation models (solution 2: icon rail + context sidebar).
// Plugins keep ownership of their navigation logic and data; host only renders and forwards clicks.

export interface SubNavItem {
  id: string
  label: string
  badge?: string
  active?: boolean
}

export interface SubNavGroup {
  label?: string
  items: SubNavItem[]
}

export interface SubNavModel {
  title?: string
  settingsId?: string
  groups: SubNavGroup[]
}

const MAX_STR = 200

function cleanStr(value: unknown, max = MAX_STR): string | undefined {
  if (typeof value !== 'string') return undefined
  const s = value.trim()
  return s ? s.slice(0, max) : undefined
}

/** Validate and normalize a plugin's `ihb:subnav-model` payload. Returns null when unusable. */
export function parseSubNavModel(data: unknown): SubNavModel | null {
  if (!data || typeof data !== 'object') return null
  const raw = data as Record<string, unknown>
  if (!Array.isArray(raw.groups)) return null

  const groups: SubNavGroup[] = []
  for (const g of raw.groups.slice(0, 40)) {
    if (!g || typeof g !== 'object' || !Array.isArray((g as Record<string, unknown>).items)) continue
    const items: SubNavItem[] = []
    for (const it of ((g as Record<string, unknown>).items as unknown[]).slice(0, 1000)) {
      if (!it || typeof it !== 'object') continue
      const rec = it as Record<string, unknown>
      const id = cleanStr(rec.id, 200)
      const label = cleanStr(rec.label, 200)
      if (!id || !label) continue
      const item: SubNavItem = { id, label }
      const badge = cleanStr(rec.badge, 40)
      if (badge) item.badge = badge
      if (rec.active === true) item.active = true
      items.push(item)
    }
    if (items.length === 0) continue
    const group: SubNavGroup = { items }
    const label = cleanStr((g as Record<string, unknown>).label)
    if (label) group.label = label
    groups.push(group)
  }

  if (groups.length === 0) return null
  const model: SubNavModel = { groups }
  const title = cleanStr(raw.title)
  const settingsId = cleanStr(raw.settingsId)
  if (title) model.title = title
  if (settingsId) model.settingsId = settingsId
  return model
}

/** Outgoing action payload sent from host sub-sidebar to plugin iframe. */
export function buildSubNavSelectMessage(id: string): { type: 'ihb:subnav-select'; id: string } {
  return { type: 'ihb:subnav-select', id }
}
