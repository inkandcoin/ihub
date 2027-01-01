// Pure helpers for `render: "list"` command results in the launcher.
// Kept dependency-free so they can be tested directly with `node --test`.

export type CommandListItem = {
  title: string
  subtitle?: string
  badge?: string
  copy?: string
  url?: string
}

/** Only absolute http(s) URLs may be opened from plugin-supplied list items. */
export function safeHttpUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!/^https?:\/\//i.test(trimmed)) return ''
  try {
    new URL(trimmed)
    return trimmed
  } catch {
    return ''
  }
}

/**
 * Extract `{ title, subtitle, badge, copy, url }` rows from `result.data.items`
 * (or a top-level array in `result.data`).
 *
 * Returns:
 *   - `null`  -> no usable list payload; caller falls back to plain text `<pre>`
 *   - `[]`    -> a valid empty list; caller renders an empty state
 *   - items   -> non-empty list of valid rows (malformed rows skipped)
 */
export function extractCommandListItems(data: unknown): CommandListItem[] | null {
  let rawItems: unknown[] | null = null
  if (Array.isArray(data)) {
    rawItems = data
  } else if (data && typeof data === 'object') {
    const candidate = (data as Record<string, unknown>).items
    if (Array.isArray(candidate)) rawItems = candidate
  }
  if (!rawItems) return null
  if (rawItems.length === 0) return []

  const items: CommandListItem[] = []
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    if (typeof rec.title !== 'string' || !rec.title.trim()) continue
    const item: CommandListItem = { title: rec.title.trim() }
    if (typeof rec.subtitle === 'string' && rec.subtitle.trim()) item.subtitle = rec.subtitle.trim()
    if (typeof rec.badge === 'string' && rec.badge.trim()) item.badge = rec.badge.trim()
    if (typeof rec.copy === 'string' && rec.copy) item.copy = rec.copy
    const url = safeHttpUrl(rec.url)
    if (url) item.url = url
    items.push(item)
  }
  return items.length ? items : null
}
