// Pure protocol helpers for plugin quick panels hosted inside the launcher.
// Dependency-free so `node --test` can exercise URL and message validation directly.

export const QUICK_PANEL_MAX_TEXT = 200 * 1024

export interface StagePayload {
  /** Free argument text from the top bar (e.g. chip arg or free filter query). */
  query: string
  /** Chosen subcommand name ("" when none / no CLI). */
  sub: string
  /** Positional slot values keyed by param name (strings as typed; no re-parsing). */
  slots: Record<string, string>
  /** Declared flags: true for boolean switches, string for valued flags. */
  flags: Record<string, string | boolean>
  /** Argv passed to CLI (flags first, then positionals). */
  argv: string[]
  /** Whether the command line currently passes CLI validation. */
  ready: boolean
}

export type QuickPanelHostMessage =
  | { type: 'ihub:init'; theme: string; query: string; lang?: string }
  | { type: 'ihub:focus-input' }
  | { type: 'ihub:theme'; theme: string; skin?: string; tokens?: Record<string, string> }
  | ({ type: 'ihub:query-change' } & StagePayload)
  | ({ type: 'ihub:command-submit' } & StagePayload)
  | { type: 'ihub:nav'; dir: 1 | -1 }
  | { type: 'ihub:paste-result'; ok: boolean; pasted: boolean; code: string }

export interface PopoutRequest {
  path: string
  title?: string
  width?: number
  height?: number
  frameless?: boolean
  alwaysOnTop?: boolean
  stateKey?: string
}

export type QuickPanelPluginMessage =
  | { action: 'ready' }
  | { action: 'theme-ready' }
  | { action: 'back' }
  | { action: 'close' }
  | { action: 'open-full' }
  | { action: 'copy'; text: string }
  | { action: 'paste'; text: string; autoPaste: boolean }
  | { action: 'popout'; popout: PopoutRequest }

export function parsePopoutRequest(data: unknown): PopoutRequest | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const rawPath = typeof rec.path === 'string' ? rec.path.trim() : ''
  if (!rawPath || rawPath.length > 256) return null
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath) || rawPath.startsWith('//') || rawPath.includes('..') || /[\r\n\t\0]/.test(rawPath)) {
    return null
  }
  const out: PopoutRequest = { path: rawPath }
  if (typeof rec.title === 'string' && rec.title.trim()) out.title = rec.title.trim().slice(0, 120)
  if (typeof rec.width === 'number' && Number.isFinite(rec.width)) {
    out.width = Math.max(200, Math.min(1600, Math.round(rec.width)))
  }
  if (typeof rec.height === 'number' && Number.isFinite(rec.height)) {
    out.height = Math.max(180, Math.min(1200, Math.round(rec.height)))
  }
  if (typeof rec.frameless === 'boolean') out.frameless = rec.frameless
  if (typeof rec.always_on_top === 'boolean') out.alwaysOnTop = rec.always_on_top
  if (typeof rec.state_key === 'string') {
    const sk = rec.state_key.trim()
    if (sk && sk.length <= 96 && /^[a-zA-Z0-9._:-]+$/.test(sk)) out.stateKey = sk
  }
  return out
}

/** Resolve a plugin-supplied relative popout path strictly within the plugin's own panel origin. */
export function resolvePluginPopoutUrl(
  pluginPanelUrl: string,
  relPath: string,
  fallbackOrigin: string,
): string | null {
  if (!pluginPanelUrl || !relPath) return null
  try {
    const base = new URL(pluginPanelUrl, fallbackOrigin)
    const cleanRel = relPath.replace(/^\/+/, '')
    const target = new URL(cleanRel, base)
    if (target.origin !== base.origin) return null
    if (base.pathname.startsWith('/plugins/')) {
      const prefix = base.pathname.endsWith('/') ? base.pathname : base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1)
      if (!target.pathname.startsWith(prefix)) return null
    }
    return target.toString()
  } catch {
    return null
  }
}

/** Append `surface=launcher` (and optional `q`) without clobbering existing params. */
export function buildQuickPanelUrl(
  baseUrl: string,
  baseOrigin: string,
  initialQuery = '',
): string {
  const url = new URL(baseUrl, baseOrigin)
  url.searchParams.set('surface', 'launcher')
  const q = initialQuery.trim()
  if (q) url.searchParams.set('q', q)
  return url.toString()
}

/** Convert commandPalette's slots/flags into a flat bridge payload without type coercion. */
export function buildStagePayload(input: {
  query: string
  sub?: string
  slots?: Array<{ name: string; value: string }>
  flags?: Array<{ name: string; value?: string }>
  argv?: string[]
  ready?: boolean
}): StagePayload {
  const slots: Record<string, string> = {}
  for (const s of input.slots ?? []) slots[s.name] = s.value
  const flags: Record<string, string | boolean> = {}
  for (const f of input.flags ?? []) flags[f.name] = f.value !== undefined ? f.value : true
  return {
    query: input.query,
    sub: input.sub ?? '',
    slots,
    flags,
    argv: input.argv ?? [],
    ready: input.ready ?? false,
  }
}

/** Parse one iframe message into a whitelisted host action (or null to ignore). */
export function parseQuickPanelMessage(data: unknown): QuickPanelPluginMessage | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  switch (rec.type) {
    case 'ihub:ready':
      return { action: 'ready' }
    case 'ihub:theme-ready':
      return { action: 'theme-ready' }
    case 'ihub:back':
      return { action: 'back' }
    case 'ihub:close':
      return { action: 'close' }
    case 'ihub:open-full':
      return { action: 'open-full' }
    case 'ihub:popout': {
      const popout = parsePopoutRequest(rec)
      return popout ? { action: 'popout', popout } : null
    }
    case 'ihub:copy':
    case 'ihub:paste': {
      const text = typeof rec.text === 'string' ? rec.text : ''
      if (!text.trim() || text.length > QUICK_PANEL_MAX_TEXT) return null
      if (rec.type === 'ihub:copy') return { action: 'copy', text }
      return { action: 'paste', text, autoPaste: rec.auto_paste !== false }
    }
    default:
      return null
  }
}
