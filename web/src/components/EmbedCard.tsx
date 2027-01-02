//! An embedded card: the plugin ships the HTML, the host ships the sandbox.
//!
//! Why a sandbox with no `allow-same-origin`: the wall is the always-open screen, so a card that could
//! reach the host API is a hole multiplied by every cell on every page. Without same-origin the document
//! has an opaque origin, so it cannot read `/api/*`, cannot touch the parent document, and its own
//! `'self'` matches nothing (the app CSP is inherited, so `connect-src 'self'` is empty for it).
//!
//! How it gets data: the host fetches it the ordinary way (the plugin's own `fetch`, the same code path
//! as the CLI and MCP faces) and pushes the finished cell over `postMessage`.
//!
//! How interactive cards write back: they send `{ type: 'ihub:cell-action', id, method, path, body }`
//! over `postMessage`. The host verifies `event.source === frame.contentWindow`, derives the owning
//! plugin id from the cell, and only forwards `POST`/`PUT`/`DELETE` requests strictly inside
//! `/api/<plugin-id>/...` — preserving the sandbox boundary while letting cards edit their own state.
import { useEffect, useRef } from 'react'

import { api, type Cell } from '../api'
import { apiUrl } from '../backendUrl'
import { parsePopoutRequest, resolvePluginPopoutUrl } from '../quickPanelBridge'

export type CellMessage = {
  type: 'ihub:cell'
  cell: Cell
  /** The structured payload the producer attached (`embed.data`): a series, rows, whatever it draws. */
  data: unknown
  theme: 'light' | 'dark'
  editMode?: boolean
}

type CellActionRequest = {
  type: 'ihub:cell-action'
  id?: string | number
  method?: string
  path?: string
  body?: unknown
  /** Defaults to true; set false during rapid autosave keystrokes when an immediate wall refresh isn't needed. */
  refresh?: boolean
}

const ALLOWED_ACTION_METHODS = new Set(['POST', 'PUT', 'DELETE'])

function owningPluginId(cell: Cell): string {
  const fromSource = (cell.source || '').split(':')[0].trim()
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(fromSource)) return fromSource
  const fromId = (cell.id || '').split('.')[0].trim()
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(fromId)) return fromId
  return ''
}

function safePluginActionPath(pluginId: string, rawPath: unknown): string | null {
  if (!pluginId || typeof rawPath !== 'string') return null
  const prefix = `/api/${pluginId}/`
  if (!rawPath.startsWith(prefix)) return null
  if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('#') || /[\x00-\x1f]/.test(rawPath)) {
    return null
  }
  try {
    const decoded = decodeURIComponent(rawPath)
    if (!decoded.startsWith(prefix) || decoded.includes('..') || decoded.includes('\\')) return null
  } catch {
    return null
  }
  return rawPath
}

export function EmbedCard({
  cell,
  editMode = false,
  onMutate,
}: {
  cell: Cell
  editMode?: boolean
  onMutate?: () => void
}) {
  const frame = useRef<HTMLIFrameElement | null>(null)
  const html = cell.embed?.html ?? ''
  const onMutateRef = useRef(onMutate)
  onMutateRef.current = onMutate
  const pluginId = owningPluginId(cell)

  useEffect(() => {
    const el = frame.current
    if (!el) return
    // Sent on load and again whenever the cell object changes (a fetch result, a theme switch):
    // `card.html` is deliberately static, so nothing re-mounts the frame.
    const send = () => {
      const message: CellMessage = {
        type: 'ihub:cell',
        cell,
        data: cell.embed?.data ?? null,
        theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
        editMode,
      }
      el.contentWindow?.postMessage(message, '*')
    }
    el.addEventListener('load', send)
    if (el.contentDocument?.readyState === 'complete') send()
    return () => el.removeEventListener('load', send)
  }, [cell, html, editMode])

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const el = frame.current
      if (!el || event.source !== el.contentWindow) return
      const raw = event.data as Record<string, unknown> | null
      if (!raw || typeof raw !== 'object') return

      if (raw.type === 'ihub:popout') {
        if (!pluginId) return
        const pop = parsePopoutRequest(raw)
        if (!pop) return
        const host = window.location.hostname
        const port = window.location.port ? `:${window.location.port}` : ''
        const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
        const panelBase = isLoopback
          ? `${window.location.protocol}//${pluginId}.ihub.localhost${port}/`
          : `${window.location.origin}/plugins/${encodeURIComponent(pluginId)}/panel/`
        const target = resolvePluginPopoutUrl(panelBase, pop.path, window.location.origin)
        if (!target) return
        void api
          .popoutWindow(target, pop.title || cell.title, {
            width: pop.width,
            height: pop.height,
            frameless: pop.frameless,
            always_on_top: pop.alwaysOnTop,
            state_key: pop.stateKey,
          })
          .then((res) => {
            if (res.mode === 'browser' && res.url) {
              const w = pop.width ?? 300
              const h = pop.height ?? 320
              window.open(res.url, '_blank', `popup,width=${w},height=${h},noopener,noreferrer`)
            }
          })
          .catch(() => {})
        return
      }

      const msg = raw as unknown as CellActionRequest
      if (msg.type !== 'ihub:cell-action') return

      const reply = (ok: boolean, data?: unknown, error?: string) => {
        el.contentWindow?.postMessage(
          { type: 'ihub:cell-action-result', id: msg.id, ok, data, error },
          '*',
        )
      }

      const method = String(msg.method || 'POST').toUpperCase()
      if (!ALLOWED_ACTION_METHODS.has(method)) {
        reply(false, undefined, `Unsupported method: ${method}`)
        return
      }
      const path = safePluginActionPath(pluginId, msg.path)
      if (!path) {
        reply(false, undefined, 'Action path outside plugin namespace')
        return
      }

      try {
        const res = await fetch(apiUrl(path), {
          method,
          headers: msg.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: msg.body !== undefined ? JSON.stringify(msg.body) : undefined,
        })
        let payload: unknown = null
        try {
          payload = await res.json()
        } catch {
          payload = null
        }
        if (!res.ok) {
          const detail =
            payload && typeof payload === 'object' && 'detail' in payload
              ? String((payload as { detail: unknown }).detail)
              : `HTTP ${res.status}`
          reply(false, payload, detail)
          return
        }
        reply(true, payload)
        if (msg.refresh !== false) {
          onMutateRef.current?.()
        }
      } catch (err) {
        reply(false, undefined, err instanceof Error ? err.message : String(err))
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [pluginId])

  const style = {
    ...(cell.embed?.height ? { height: cell.embed.height } : {}),
    ...(editMode ? { pointerEvents: 'none' as const } : {}),
  }

  return (
    <iframe
      ref={frame}
      title={cell.title}
      srcDoc={html}
      // No allow-same-origin on purpose: this is the whole boundary.
      // Interactive cards talk back via `ihub:cell-action`, scoped strictly to `/api/<owning-plugin>/`.
      sandbox="allow-scripts"
      loading="lazy"
      className="bento-card__embed"
      style={Object.keys(style).length > 0 ? style : undefined}
    />
  )
}
