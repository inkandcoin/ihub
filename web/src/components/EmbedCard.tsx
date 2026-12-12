//! An embedded card: the plugin ships the HTML, the host ships the sandbox.
//!
//! Why a sandbox with no `allow-same-origin`: the wall is the always-open screen, so a card that could
//! reach the host API is a hole multiplied by every cell on every page. Without same-origin the document
//! has an opaque origin, so it cannot read `/api/*`, cannot touch the parent document, and its own
//! `'self'` matches nothing (the app CSP is inherited, so `connect-src 'self'` is empty for it).
//!
//! How it gets data: the host fetches it the ordinary way (the plugin's own `fetch`, the same code path
//! as the CLI and MCP faces) and pushes the finished cell over `postMessage`. One data path, one set of
//! limits, one failure story — the card cannot quietly become a second network client.
import { useEffect, useRef } from 'react'

import type { Cell } from '../api'

export type CellMessage = {
  type: 'ihub:cell'
  cell: Cell
  /** The structured payload the producer attached (`embed.data`): a series, rows, whatever it draws. */
  data: unknown
  theme: 'light' | 'dark'
}

export function EmbedCard({ cell }: { cell: Cell }) {
  const frame = useRef<HTMLIFrameElement | null>(null)
  const html = cell.embed?.html ?? ''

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
      }
      el.contentWindow?.postMessage(message, '*')
    }
    el.addEventListener('load', send)
    if (el.contentDocument?.readyState === 'complete') send()
    return () => el.removeEventListener('load', send)
  }, [cell, html])

  return (
    <iframe
      ref={frame}
      title={cell.title}
      srcDoc={html}
      // No allow-same-origin on purpose: this is the whole boundary. No forms either.
      sandbox="allow-scripts"
      loading="lazy"
      className="bento-card__embed"
      style={cell.embed?.height ? { height: cell.embed.height } : undefined}
    />
  )
}
