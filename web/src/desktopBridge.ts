// Desktop shell bridge backed by ihub's unified Go HTTP API.
// Desktop WebView windows and browsers share the exact same HTTP surface.

import { apiUrl } from './backendUrl'

export type MacApp = {
  id: string
  name: string
  display_name: string
  path: string
  icon?: string | null
  bundle_id?: string | null
}

export function isNativeLauncherView(): boolean {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('view') === 'launcher'
}

/** Hotkey string → symbol form, e.g. "Option+Shift+Space" → "⌥ ⇧ Space" */
export function formatHotkey(hotkey: string): string {
  const map: Record<string, string> = {
    option: '⌥',
    alt: '⌥',
    cmd: '⌘',
    command: '⌘',
    meta: '⌘',
    ctrl: '⌃',
    control: '⌃',
    shift: '⇧',
    space: 'Space',
    enter: '↩',
    return: '↩',
    esc: 'ESC',
    escape: 'ESC',
    tab: '⇥',
    backspace: '⌫',
  }
  return hotkey
    .split('+')
    .map((p) => map[p.trim().toLowerCase()] ?? p.trim())
    .join(' ')
}

export const desktopBridge = {
  getApps: async (): Promise<MacApp[]> => {
    try {
      const res = await fetch(apiUrl('/api/apps'))
      if (!res.ok) return []
      const data = (await res.json()) as { apps?: Array<{ name: string; path: string; icon?: string }> }
      return (data.apps ?? []).map((a) => ({
        id: a.path,
        name: a.name,
        display_name: a.name,
        path: a.path,
        icon: a.icon || apiUrl(`/api/apps/icon?path=${encodeURIComponent(a.path)}`),
      }))
    } catch {
      return []
    }
  },

  launchApp: async (path: string): Promise<void> => {
    await fetch(apiUrl('/api/apps/launch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    })
  },

  setPinned: async (pinned: boolean): Promise<boolean> => {
    await fetch(apiUrl('/api/window/pin-launcher'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned }),
    }).catch(() => {})
    return pinned
  },

  hideWindow: async (): Promise<void> => {
    await fetch(apiUrl('/api/window/hide-launcher'), { method: 'POST' }).catch(() => {})
  },

  openWallWindow: async (): Promise<void> => {
    await fetch(apiUrl('/api/window/open-wall'), { method: 'POST' }).catch(() => {})
  },

  openExternal: async (target: { tool?: string; path?: string; url?: string }): Promise<void> => {
    await fetch(apiUrl('/api/window/open'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target),
    }).catch(() => {})
  },

  openCapsule: async (url: string): Promise<string> => {
    const target = apiUrl(url)
    if (isNativeLauncherView()) {
      // Open via system browser so relative assets and PUT saves hit the backend origin.
      await fetch(apiUrl('/api/window/open'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: url }),
      }).catch(() => {})
    } else {
      window.open(target, '_blank', 'noopener,noreferrer')
    }
    return target
  },
}
