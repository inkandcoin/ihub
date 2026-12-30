/**
 * What the app calls itself: the sidebar mark, the page header and the browser tab.
 *
 * The name is one setting (`app_name` in `~/.ihub/ihub.yaml`, backend-owned) with one empty value
 * meaning "the built-in name" — so a rename never gets pinned into the file and a later rename still
 * reaches every settings file written before the key existed. `index.html` carries the built-in name
 * as the `<title>` fallback, and `<DEFAULT_APP_NAME>` below is the only copy in JS.
 *
 * Reading it: one `GET /api/settings` per page load (the same request the i18n provider makes; keeping
 * them separate means the name still arrives when a catalog is on-demand and the language did not
 * change). `APP_NAME_EVENT` carries a rename made in the settings page, so the header and the tab
 * follow without a reload — the same announce-and-let-the-owner-apply contract as theme / skin.
 */
import { useEffect, useState } from 'react'
import { apiUrl } from './backendUrl'

/** The built-in name (product name, `web/index.html`'s `<title>`, the shell's bundle name) */
export const DEFAULT_APP_NAME = 'ihub'

/** Fired with `detail` = the new `app_name` (empty = back to the built-in name) */
export const APP_NAME_EVENT = 'ihub:app-name'

/** Longest name the sidebar / page header / tab can hold (the backend rejects longer writes) */
export const MAX_APP_NAME = 32

/**
 * A configured value in displayable form: whitespace-normalized (the name is always one line) and
 * falling back to the built-in name when it is empty or not a string. Matches the backend
 * `app_name` normalization, so a name written through the settings page and one read back never differ.
 */
export function appNameOf(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_APP_NAME
  const name = value.split(/\s+/).filter(Boolean).join(' ')
  return name || DEFAULT_APP_NAME
}

/**
 * The app's display name. Applying it also sets `document.title` — the browser tab for the web build,
 * the window title of the standalone wall page — so there is exactly one place that owns it.
 */
export function useAppName(): string {
  const [name, setName] = useState(DEFAULT_APP_NAME)

  useEffect(() => {
    let active = true
    const apply = (value: unknown) => {
      if (active) setName(appNameOf(value))
    }
    const onRename = (event: Event) => apply((event as CustomEvent<unknown>).detail)
    window.addEventListener(APP_NAME_EVENT, onRename)
    // The backend is the truth; no backend (static preview, tests) keeps the built-in name.
    void fetch(apiUrl('/api/settings'))
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => apply(payload?.settings?.app_name ?? payload?.app_name))
      .catch(() => {
        /* no backend: the built-in name is the right answer */
      })
    return () => {
      active = false
      window.removeEventListener(APP_NAME_EVENT, onRename)
    }
  }, [])

  useEffect(() => {
    if (document.title !== name) document.title = name
  }, [name])

  return name
}
