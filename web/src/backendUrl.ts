// Where the backend lives, for every caller that talks HTTP.
//
// Two page origins exist, and they need different answers:
//
//   * **served by the backend** (`ihub gui`, any port, Vite dev excluded) — the page is same-origin with
//     the API, so a relative path is correct and also survives a `--port` change;
//   * **inside the desktop shell** — the window loads the bundled frontend, so the origin is
//     `tauri://localhost` (or `file:`), and the backend answers on the fixed port. The shell's asset
//     protocol does **not** 404 on an unknown path: it falls back to `index.html` with **status 200**.
//     A relative `/api/...` therefore "succeeds" with an HTML page, and whatever parsed JSON out of it
//     reports a baffling `HTTP 200` failure. Every backend call must be absolute here — `request()` in
//     `api.ts` and `apiUrl()` below are the only two ways in.
//
// This lives in its own module (not in `api.ts`) because the i18n provider reads `/api/settings` too and
// `api.ts` already imports `t` from it — keeping the base URL out of that cycle.

/** Fixed backend port when the page is not served by the backend (`tauri.conf.json` CSP pins it too) */
export const FALLBACK_BASE_URL = 'http://127.0.0.1:8790'

export function getBaseUrl(): string {
  if (typeof window === 'undefined') return FALLBACK_BASE_URL
  const { protocol, port } = window.location
  // Desktop shell / Vite dev: the page is not served by the backend, so point explicitly at the
  // fixed port. Everything else is same-origin and must stay relative (after a port change the
  // frontend would otherwise connect to 8790 — possibly a different backend, or nothing at all).
  if (protocol.startsWith('tauri') || protocol === 'file:' || port === '5173' || port === '1420') {
    return FALLBACK_BASE_URL
  }
  return ''
}

/**
 * Absolute URL of a backend path, for the places that cannot go through `request()` (an `<iframe src>`).
 * Absolute URLs (a capsule's `url`, an external link) pass through untouched.
 */
export function apiUrl(path: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return path
  return `${getBaseUrl()}${path.startsWith('/') ? path : '/' + path}`
}
