// Pure helpers for declarative launcher command result views (`list`, `list-detail`, `grid`).
// Kept dependency-free so they can be tested directly with `node --test`.

export type CommandDetailField = {
  label: string
  value: string
}

export type CommandListItem = {
  title: string
  subtitle?: string
  badge?: string
  copy?: string
  url?: string
  /** Markdown or plain-text body rendered in `render: "list-detail"` preview pane */
  detail?: string
  /** Key/value metadata rows rendered in `render: "list-detail"` preview pane */
  fields?: CommandDetailField[]
  /** Safe image URL (http(s), root-relative `/`, or `data:image/`) for `grid` / `list-detail` */
  image?: string
  /** Safe CSS color literal (#hex / rgb / hsl) for `grid` color swatches */
  swatch?: string
}

export type DeclarativeRenderMode = 'list' | 'list-detail' | 'grid'

export function isDeclarativeRenderMode(mode: string): mode is DeclarativeRenderMode {
  return mode === 'list' || mode === 'list-detail' || mode === 'grid'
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

/** Safe image URI: http(s), same-origin `/...` path, or raster data:image/ URI (never SVG script). */
export function safeImageUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) return trimmed
  return safeHttpUrl(trimmed)
}

const SAFE_SWATCH_RE = /^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/i

export function safeSwatchColor(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return SAFE_SWATCH_RE.test(trimmed) ? trimmed : ''
}

/**
 * Extract structured rows from `result.data.items` (or a top-level array in `result.data`).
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
    if (typeof rec.detail === 'string' && rec.detail.trim()) item.detail = rec.detail.trim()
    else if (typeof rec.markdown === 'string' && rec.markdown.trim()) item.detail = rec.markdown.trim()
    const img = safeImageUrl(rec.image)
    if (img) item.image = img
    const sw = safeSwatchColor(rec.swatch ?? rec.color)
    if (sw) item.swatch = sw
    if (Array.isArray(rec.fields)) {
      const fields: CommandDetailField[] = []
      for (const f of rec.fields) {
        if (!f || typeof f !== 'object') continue
        const fr = f as Record<string, unknown>
        const label = typeof fr.label === 'string' ? fr.label.trim() : ''
        const value = fr.value !== undefined && fr.value !== null ? String(fr.value).trim() : ''
        if (label && value) fields.push({ label, value })
      }
      if (fields.length) item.fields = fields
    }
    items.push(item)
  }
  return items.length ? items : null
}

// ---------------------------------------------------------------------------
// Safe zero-HTML light Markdown block parser for `list-detail` preview pane
// ---------------------------------------------------------------------------

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; code: string }

export function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      i++
      continue
    }
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push({ kind: 'code', code: codeLines.join('\n') })
      continue
    }
    const hm = trimmed.match(/^(#{1,3})\s+(.+)$/)
    if (hm) {
      blocks.push({
        kind: 'heading',
        level: hm[1].length as 1 | 2 | 3,
        text: hm[2].trim(),
      })
      i++
      continue
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      const listItems: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        listItems.push(lines[i].trim().replace(/^[-*+]\s+/, ''))
        i++
      }
      blocks.push({ kind: 'list', items: listItems })
      continue
    }
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !/^[-*+]\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim())
      i++
    }
    if (paraLines.length) {
      blocks.push({ kind: 'paragraph', text: paraLines.join(' ') })
    }
  }
  return blocks
}
