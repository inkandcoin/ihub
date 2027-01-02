// Pure smart-context suggestion engine: inspects the freshest clipboard item
// (within a short recency window) and generates actionable launcher rows —
// both built-in deterministic helpers (open URL, format JSON, convert color)
// and declarative plugin matches (`manifest.json` -> `launcher.accepts`).

import { evalColor } from './instantAnswer.ts'

export type ContextKind = 'text' | 'url' | 'color' | 'code' | 'json' | 'image'

export interface RecentClipboardSnapshot {
  id: number
  kind: string
  content: string
  preview?: string
  updated_at: number // unix seconds
  source_app?: string
}

export interface ContextToolCandidate {
  id: string
  name: string
  icon: string
  app_icon?: string
  accepts?: string[]
  command?: string
  quick_panel?: string
  panel?: string
}

export type ContextSuggestionAction =
  | { kind: 'open_url'; url: string }
  | { kind: 'copy_text'; text: string }
  | { kind: 'send_to_tool'; toolId: string; payload: string }

export interface ContextSuggestion {
  id: string
  detectedKind: ContextKind
  title: string
  subtitle: string
  icon: string
  app_icon?: string
  swatch?: string
  rawContent: string
  action: ContextSuggestionAction
}

/** Only suggest actions for clipboard items captured within the last 2 minutes. */
export const CLIPBOARD_RECENCY_SECONDS = 120

export function detectClipboardKinds(item: RecentClipboardSnapshot): ContextKind[] {
  const kinds: ContextKind[] = []
  const rawKind = (item.kind || '').toLowerCase()
  const content = (item.content || '').trim()

  if (rawKind === 'image') {
    kinds.push('image')
    return kinds
  }

  if (rawKind === 'url' || /^https?:\/\/\S+$/i.test(content)) {
    kinds.push('url')
  }
  if (rawKind === 'color' || evalColor(content) !== null) {
    kinds.push('color')
  }
  if (content.length >= 2 && ((content.startsWith('{') && content.endsWith('}')) || (content.startsWith('[') && content.endsWith(']')))) {
    try {
      JSON.parse(content)
      kinds.push('json')
    } catch {
      // not valid JSON
    }
  }
  if (rawKind === 'code') {
    kinds.push('code')
  }
  if (content.length > 0 && !kinds.includes('text')) {
    kinds.push('text')
  }
  return kinds
}

function truncateInline(s: string, max = 64): string {
  const single = s.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

export interface ContextSuggestionLabels {
  openCopiedUrl: string
  formatCopiedJson: string
  convertCopiedColor: (target: string) => string
  sendToTool: (toolName: string) => string
  fromClipboard: string
}

export function buildContextSuggestions(
  clip: RecentClipboardSnapshot | null | undefined,
  tools: ContextToolCandidate[],
  labels: ContextSuggestionLabels,
  nowSec: number = Math.floor(Date.now() / 1000),
): ContextSuggestion[] {
  if (!clip) return []
  const age = nowSec - clip.updated_at
  if (age < -10 || age > CLIPBOARD_RECENCY_SECONDS) return []

  const kinds = detectClipboardKinds(clip)
  if (!kinds.length) return []

  const content = (clip.content || '').trim()
  const out: ContextSuggestion[] = []

  // 1. Built-in high-confidence contextual actions
  if (kinds.includes('url') && /^https?:\/\/\S+$/i.test(content)) {
    out.push({
      id: `ctx_url_${clip.id}`,
      detectedKind: 'url',
      title: labels.openCopiedUrl,
      subtitle: truncateInline(content, 72),
      icon: 'external',
      rawContent: content,
      action: { kind: 'open_url', url: content },
    })
  } else if (kinds.includes('color')) {
    const color = evalColor(content)
    if (color) {
      out.push({
        id: `ctx_color_${clip.id}`,
        detectedKind: 'color',
        title: labels.convertCopiedColor(color.copyValue),
        subtitle: color.subtitle,
        icon: 'palette',
        swatch: color.swatch,
        rawContent: content,
        action: { kind: 'copy_text', text: color.copyValue },
      })
    }
  } else if (kinds.includes('json')) {
    try {
      const pretty = JSON.stringify(JSON.parse(content), null, 2)
      out.push({
        id: `ctx_json_${clip.id}`,
        detectedKind: 'json',
        title: labels.formatCopiedJson,
        subtitle: truncateInline(content, 72),
        icon: 'braces',
        rawContent: content,
        action: { kind: 'copy_text', text: pretty },
      })
    } catch {
      // ignore
    }
  }

  // 2. Declarative plugin matches (`manifest.json` -> `launcher.accepts`)
  // Prefer specific kinds (url/json/color/code/image) before generic `text` to stay focused.
  const specificKinds = kinds.filter((k) => k !== 'text')
  const matchableKinds = specificKinds.length > 0 ? specificKinds : kinds

  for (const tool of tools) {
    if (out.length >= 2) break
    const accepts = (tool.accepts ?? []).map((a) => a.toLowerCase())
    if (!accepts.length) continue
    const hit = matchableKinds.find((k) => accepts.includes(k))
    if (!hit) continue
    out.push({
      id: `ctx_tool_${tool.id}_${clip.id}`,
      detectedKind: hit,
      title: labels.sendToTool(tool.name),
      subtitle: `${labels.fromClipboard} · ${truncateInline(clip.preview || content || hit, 56)}`,
      icon: tool.icon,
      app_icon: tool.app_icon,
      rawContent: content,
      action: { kind: 'send_to_tool', toolId: tool.id, payload: content },
    })
  }

  return out.slice(0, 2)
}
