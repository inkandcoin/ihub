/**
 * Whether the sidebar is open when the app starts (`sidebar_open_on_start` in `~/.ihub/settings.json`).
 *
 * This is a **startup** preference: toggling the sidebar during a session is session-only, so the
 * next launch still follows this setting. localStorage is only a first-paint cache of the last known
 * setting value (so a collapsed startup does not flash the sidebar open while `/api/settings` loads).
 */
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { apiUrl } from './backendUrl'

export const DEFAULT_SIDEBAR_OPEN_ON_START = false

const CACHE_KEY = 'ihub_sidebar_open_on_start'

/** Normalize the stored value: anything other than an explicit boolean falls back to the default (collapsed) */
export function sidebarOpenOnStartOf(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_SIDEBAR_OPEN_ON_START
}

/** Last known setting value from localStorage (synchronous, for the first paint) */
export function readCachedSidebarOpenOnStart(): boolean {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (raw === 'true') return true
    if (raw === 'false') return false
  } catch {
    // ignore storage error
  }
  return DEFAULT_SIDEBAR_OPEN_ON_START
}

/** Remember the setting value for the next first paint */
export function rememberSidebarOpenOnStart(value: boolean): void {
  try {
    localStorage.setItem(CACHE_KEY, String(value))
  } catch {
    // ignore storage error
  }
}

/**
 * Startup sidebar state from the settings file. The cached value renders immediately; once
 * `/api/settings` answers, the file becomes the truth — unless the user already toggled the sidebar
 * (or the page is the standalone wall, which forces it collapsed).
 *
 * Returns `[collapsed, setCollapsed, markUserToggled]`.
 */
export function useStartupSidebarCollapsed(
  forcedCollapsed: boolean,
): [boolean, Dispatch<SetStateAction<boolean>>, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    forcedCollapsed ? true : !readCachedSidebarOpenOnStart(),
  )
  const userToggled = useRef(false)

  useEffect(() => {
    if (forcedCollapsed) return
    let active = true
    void fetch(apiUrl('/api/settings'))
      .then((r) => (r.ok ? r.json() : null))
      .then((payload) => {
        const raw = payload?.settings?.sidebar_open_on_start ?? payload?.sidebar_open_on_start
        if (raw === undefined) return
        const open = sidebarOpenOnStartOf(raw)
        rememberSidebarOpenOnStart(open)
        if (active && !userToggled.current) setCollapsed(!open)
      })
      .catch(() => {
        /* no backend: keep the cached/default value */
      })
    return () => {
      active = false
    }
  }, [forcedCollapsed])

  return [
    collapsed,
    setCollapsed,
    () => {
      userToggled.current = true
    },
  ]
}
