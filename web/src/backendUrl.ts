// Base URL resolver for API calls. Pages served by the Go server use relative paths
// (so custom ports just work); Vite dev (`5173`) points explicitly at the local server.

export const FALLBACK_BASE_URL = 'http://127.0.0.1:8790'

export function getBaseUrl(): string {
  if (typeof window === 'undefined') return ''
  const { protocol, port } = window.location
  if (protocol === 'file:' || port === '5173') {
    return FALLBACK_BASE_URL
  }
  return ''
}

/** Absolute URL for `<iframe src>` and other non-request() callers; absolute URLs pass through. */
export function apiUrl(path: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return path
  return `${getBaseUrl()}${path.startsWith('/') ? path : '/' + path}`
}
