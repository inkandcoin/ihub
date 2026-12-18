import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import {
  api,
  ApiError,
  pluginConfigs,
  type PluginConfigTool,
  type Tool,
  type WallLayoutEntry,
  type WallResult,
} from './api'
import { apiUrl } from './backendUrl'
import { useAppName } from './appName'
import { useStartupSidebarCollapsed } from './sidebarStartup'
import { tauriBridge, formatHotkey, isTauri } from './tauriBridge'
import Launcher, { type BuiltinToolItem } from './components/Launcher'
import DialogHost, { uiAlert, uiPrompt } from './components/DialogHost'
import Dashboard from './components/Dashboard'
import Services from './components/Services'
import Links from './components/Links'
// Tool pages are `lazy()` chunks: the sidebar is one tool per page, so the wall/launcher first paint
// should not carry Scheduler / RSS / Vitals (they mount only when you open that page). `Services` and
// `Links` stay eager — they are one-line wrappers around `CardsPanel`, and splitting both would just
// turn the shared panel into a third chunk that the first page change has to fetch anyway.
//
// This is copy-safe without extra work: the strings these panels use live in the eager `tools`
// catalog, not in an on-demand one (see i18n/index.tsx).
const Scheduler = lazy(() => import('./components/Scheduler'))
const Rss = lazy(() => import('./components/Rss'))
const Vitals = lazy(() => import('./components/Vitals'))
// Settings is a whole separate view (never part of the first paint): it is a code-split chunk, so the
// launcher and the wall do not ship the settings screens. Its own sections are split again in
// components/settings/registry.tsx; Settings.tsx owns that inner <Suspense>.
//
// Its **copy** is split too: `settings.ts` / `settings-panels.ts` are on-demand catalogs
// (i18n/index.tsx) because together they are more text than everything the first paint shows. Awaiting
// them here — before the component module is handed to React — is what keeps that safe: no settings
// label can render as a raw key.
const Settings = lazy(async () => {
  await loadCatalogs('settings', 'settings-panels')
  return import('./components/Settings')
})
import { CardState } from './components/Card'
import { cardSpec, statusTone } from './components/cardRegistry'
import { Icon } from './components/icons/Icon'
import { ToolIcon } from './components/icons/ToolIcon'
import { StatusDot } from './components/icons/status'
import type { WallCustomize } from './components/Dashboard'
import {
  DEFAULT_PREFS,
  PANEL_SKIN_EVENT,
  PANEL_THEME_EVENT,
  SKINS,
  clearPrefsPending,
  loadPrefs,
  markPrefsMigrated,
  markPrefsPending,
  prefsHaveContent,
  prefsMigrated,
  prefsPending,
  sanitizePrefs,
  savePrefs,
  toWallSnapshot,
  wallConfigIsPristine,
  type CardSize,
  type PanelPrefs,
  type ThemeMode,
  type ThemeSkin,
} from './panelPrefs'
import { t, useI18n, loadCatalogs } from './i18n'

// The host has three views: search launcher / tool workbench / settings
type ViewMode = 'launcher' | 'workbench' | 'settings'

// The workbench is "sidebar = tabs, one tool per page": only the current tool is mounted, so
// switching in the sidebar is a real page change (not scrolling a long page).
// The bento layout does not live here — it belongs to the wall module (cells laid out as a grid,
// see components/Dashboard.tsx).

// Tools with a dedicated panel; the rest (a tool entry but no panel) get a one-line explanation
// in the content area — a panel is a frontend component, and while the backend auto-discovers new
// adapters, someone still has to write that screen.
const PANEL_TOOLS = ['dashboard', 'scheduler', 'rss', 'services', 'links', 'vitals']

/** How long a plugin panel may stay blank before the wall says so instead of showing an empty box */
const PANEL_LOAD_TIMEOUT_MS = 10_000

// Each tool's title/icon is registered in components/cardRegistry.ts (that list doubles as the
// panel-component inventory) — the tool page header and the deep-link fallback both read it.
// Order = the /api/tools return order (adapters are scanned in directory-entry order, **not**
// alphabetical; measured: dashboard → rss → scheduler).

// Launcher search keywords per tool id. Resolved through t() at render time (never frozen at
// module scope), so a language switch is picked up on the next render.
function toolKeywords(id: string): string | undefined {
  switch (id) {
    case 'dashboard':
      return t('app.keywords.dashboard')
    case 'scheduler':
      return t('app.keywords.scheduler')
    case 'vitals':
      return t('app.keywords.vitals')
    default:
      return undefined
  }
}

export default function App() {
  const { t, lang } = useI18n()
  /** What the app calls itself (`settings.json: app_name`): sidebar mark, page header and browser tab */
  const appName = useAppName()
  const pathname = window.location.pathname
  const appMatch = pathname.match(/^\/apps\/([a-zA-Z0-9_-]+)/)
  const isSettingsPath = pathname === '/settings'

  const params = new URLSearchParams(window.location.search)
  const queryTool = appMatch ? appMatch[1] : params.get('tool')
  const initialView = isSettingsPath ? 'settings' : params.get('view')
  const initialSection = params.get('section') ?? undefined

  // In the Tauri desktop shell, no arguments means the launcher search state; on a plain web page
  // the default is the workbench. Path routing: /apps/<id>, /settings, plus
  // /?tool=rss&q=…, /?view=settings&section=hotkeys and /?view=wall.
  const [viewMode, setViewMode] = useState<ViewMode>(
    initialView === 'settings'
      ? 'settings'
      : queryTool
        ? 'workbench'
        : isTauri()
          ? 'launcher'
          : 'workbench',
  )
  const [settingsSection, setSettingsSection] = useState(initialSection ?? 'general')
  // Remember which view the settings page was entered from so "back" returns there
  // (launcher ↔ workbench ↔ settings)
  const settingsReturnView = useRef<'launcher' | 'workbench'>('workbench')

  // Startup state comes from `settings.json: sidebar_open_on_start`; toggling during a session is
  // session-only (the next launch follows the setting again). The standalone wall always collapses it.
  const [sidebarCollapsed, setSidebarCollapsed, markSidebarToggled] = useStartupSidebarCollapsed(
    initialView === 'wall',
  )

  const toggleSidebar = useCallback(() => {
    markSidebarToggled()
    setSidebarCollapsed((prev) => !prev)
  }, [markSidebarToggled, setSidebarCollapsed])
  const [sidebarEditHost, setSidebarEditHost] = useState<HTMLDivElement | null>(null)

  const [tools, setTools] = useState<Tool[]>([])
  /** Plugin declarations (/api/plugins): the desktop widget library uses them to attribute "which cell belongs to which app" (the tiles field) */
  const [plugins, setPlugins] = useState<PluginConfigTool[]>([])
  // Default landing spot without a deep link: desktop shell lands on a tool (vitals), web lands on the Bento wall.
  const [active, setActive] = useState(queryTool ?? (isTauri() ? 'vitals' : 'dashboard'))
  const [error, setError] = useState('')
  /** The error's "what to do" (ApiError.hint): the next step suggested when the backend is down or stuck */
  const [errorHint, setErrorHint] = useState('')
  const [isPinned, setIsPinned] = useState(false)
  /** Bumped whenever the launcher is brought up again (hotkey / ⌘K): a fresh, empty session. */
  const [launcherNonce, setLauncherNonce] = useState(0)
  /** Web-only ⌘K command palette modal (never navigates the whole page away from the wall) */
  const [webLauncherOpen, setWebLauncherOpen] = useState(false)
  const [webLauncherPinned, setWebLauncherPinned] = useState(false)
  /** Latest viewMode for the window-focus listener (it must not re-subscribe on every view change) */
  const viewModeRef = useRef(viewMode)
  useEffect(() => {
    viewModeRef.current = viewMode
  }, [viewMode])
  const [hotkey, setHotkey] = useState('Option+Space')
  const [hotkeyError, setHotkeyError] = useState('')
  // Panel customizations (theme / card sizes / visibility). localStorage is only the cold-start cache
  // (so the first paint is already themed and correctly laid out); the truth is the wall's config files,
  // adopted right below. Unreadable cache data falls back to the factory defaults.
  const [prefs, setPrefs] = useState<PanelPrefs>(() => loadPrefs())
  const [customizeOpen, setCustomizeOpen] = useState(false)
  /**
   * Desktop edit mode (like "edit home screen" on a phone) — deliberately **separate** from the
   * "customize" popover:
   *   * edit mode = items can be dragged, added and removed (handles and the widget library appear
   *     on the wall), and no popover blocks the wall;
   *   * customize popover = settings panel for appearance and per-cell size, an overlay.
   * Merging the two into one switch was tried earlier: the popover covered the wall and swallowed
   * every click on the handles (measured).
   */
  const [editMode, setEditMode] = useState(false)

  // Theme and skin both go on <html>: the mode's tokens and the "dark utility → light surface" bridge
  // live in theme-light.css, the palettes in theme-skins.css. useLayoutEffect keeps them in place
  // before paint, so a light / non-factory preference never flashes the factory look first.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = prefs.theme
    document.documentElement.dataset.skin = prefs.skin
  }, [prefs.theme, prefs.skin])

  // ————————————————————— the wall's config files —————————————————————
  // `~/.ihub/wall.yaml` (people + agents: theme, pages, order, size tiers, hidden ids) and
  // `~/.ihub/wall.layout.json` (the app: drag coordinates, icon folders) are the truth. localStorage
  // keeps a copy for the first paint plus a "this change never landed" marker — see panelPrefs.ts.
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  /** Version of the files this page has loaded; `''` = never loaded, and then nothing may be written */
  const wallVersion = useRef('')
  const [wallPaths, setWallPaths] = useState<{ yaml: string; layout: string } | null>(null)
  const [wallWarnings, setWallWarnings] = useState<string[]>([])
  /** The file changed while edit mode was on: applying it mid-edit would reflow the grid under the finger */
  const [wallConflict, setWallConflict] = useState(false)
  /** Bumped when the tool list / plugin set changes: the wall refetches its cells instead of waiting for the slow poll */
  const [registryNonce, setRegistryNonce] = useState(0)
  /**
   * The exact object the last adopt put into state. The persist effect skips *that* object (otherwise
   * adopting the file would echo straight back as a write) — comparing the object rather than using a
   * one-shot flag, because a user change batched into the same render must still be saved.
   */
  const adoptedPrefs = useRef<PanelPrefs | null>(null)
  const editModeRef = useRef(editMode)
  editModeRef.current = editMode
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Bumped on every change and every write, so an in-flight response never overwrites newer state */
  const saveGen = useRef(0)
  /** Local state that the files do not have yet: the config poller must not adopt the old file over it */
  const wallDirty = useRef(false)

  /** Take the backend's config as this page's state (boot, hot reload, and after a write) */
  const adoptWall = useCallback((res: WallResult) => {
    const next = sanitizePrefs(res.config)
    adoptedPrefs.current = next
    wallVersion.current = res.version
    wallDirty.current = false
    setPrefs(next)
    setWallWarnings(Array.isArray(res.warnings) ? res.warnings : [])
    setWallPaths(res.paths ?? null)
    setWallConflict(false)
  }, [])

  const loadWall = useCallback(async () => {
    try {
      adoptWall(await api.dashboardWall())
    } catch {
      // Backend down / frontend not built: the cached copy keeps the wall usable and nothing is written
    }
  }, [adoptWall])

  /**
   * Write the current snapshot back to the two files.
   *
   * `base_version` lets the backend refuse the **YAML half** when a hand edit landed in between — the
   * layout half still applies, because theme/packing/tiers/hidden (YAML) and coordinates (JSON) are
   * disjoint fields. So neither side ever clobbers the other, and no "which change wins" dialog is
   * needed.
   */
  const flushWall = useCallback(async () => {
    if (!wallVersion.current) return
    const gen = ++saveGen.current
    const snapshot = toWallSnapshot(prefsRef.current)
    try {
      const res = await api.dashboardWallSave({ config: snapshot, base_version: wallVersion.current })
      if (gen !== saveGen.current) return // a newer snapshot is already on its way
      adoptWall(res)
      clearPrefsPending()
    } catch {
      // Keep the pending marker: the next boot (or the next change) retries the same snapshot
    }
  }, [adoptWall])

  // Boot: adopt the files. A pending marker means the last change never reached them (window closed,
  // backend down) — push that first, so a lost drag is recovered instead of silently reverted.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const pendingBase = prefsPending()
      if (pendingBase) {
        try {
          const res = await api.dashboardWallSave({
            config: toWallSnapshot(prefsRef.current),
            base_version: pendingBase,
          })
          if (!cancelled) {
            adoptWall(res)
            clearPrefsPending()
          }
        } catch {
          // Fall through: read the file instead; the marker stays for the next boot
        }
      }
      if (cancelled || wallVersion.current) return
      // One-time cache → file migration. Until this ran, the wall lived in localStorage only; the files
      // are the truth now, but a template that has never held anything must not throw that away. Both
      // sides are checked, so this can never overwrite a file a human has edited.
      const cached = prefsRef.current
      if (!prefsMigrated() && prefsHaveContent(cached)) {
        try {
          const res = await api.dashboardWall()
          if (cancelled) return
          if (wallConfigIsPristine(res.config)) {
            const saved = await api.dashboardWallSave({ config: toWallSnapshot(cached) })
            if (cancelled) return
            adoptWall(saved)
            markPrefsMigrated()
            return
          }
          adoptWall(res)
          markPrefsMigrated()
          return
        } catch {
          // Backend down: fall through to the plain read below, which retries through the poller
        }
      }
      markPrefsMigrated()
      await loadWall()
    })()
    return () => {
      cancelled = true
    }
  }, [adoptWall, loadWall])

  // Persist: localStorage always (first paint + cold-start cache), the files once we know their version.
  // Debounced, because one drag rewrites the whole page snapshot.
  useEffect(() => {
    savePrefs(prefs)
    if (adoptedPrefs.current === prefs) return // this render *is* the file we just adopted
    if (!wallVersion.current) return
    wallDirty.current = true
    markPrefsPending(wallVersion.current)
    saveGen.current += 1 // invalidate the adopt of any write already in flight
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      void flushWall()
    }, 400)
  }, [prefs, flushWall])

  // Closing the window right after a drag must not lose it: flush on hide. The write is a full
  // snapshot, so a duplicate is harmless — and the pending marker makes the next boot retry anyway.
  useEffect(() => {
    const flushNow = () => {
      if (!saveTimer.current) return
      clearTimeout(saveTimer.current)
      saveTimer.current = null
      if (!wallVersion.current) return
      void api
        .dashboardWallSave(
          { config: toWallSnapshot(prefsRef.current), base_version: wallVersion.current },
          { keepalive: true },
        )
        .catch(() => null)
    }
    const onVisibility = () => {
      if (document.hidden) flushNow()
    }
    window.addEventListener('pagehide', flushNow)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flushNow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  /**
   * Hot reload: the config **is a file**, so poll it while the page is visible.
   *
   * A dedicated small request is required rather than reusing the cells envelope: that one refreshes
   * every ~60s, which does not feel like "I saved the file and the wall followed". This is one local
   * file read plus a hash per tick, and nothing at all runs while the page is hidden.
   *
   * A hand edit while edit mode is on is **held back** (applying it mid-drag would yank the grid): the
   * wall shows a reload banner instead. Unsaved local state (`wallDirty`) also blocks adoption — the
   * pending write is the newer intent, and adopting the old file first would throw it away.
   */
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (cancelled) return
      if (!document.hidden) {
        try {
          const res = await api.dashboardWall()
          if (!cancelled && res.version !== wallVersion.current && !wallDirty.current) {
            if (editModeRef.current) setWallConflict(true)
            else adoptWall(res)
          }
        } catch {
          // Backend not up yet: the next tick tries again
        }
      }
      if (!cancelled) timer = setTimeout(() => void tick(), 3000)
    }
    timer = setTimeout(() => void tick(), 3000)
    const onVisibility = () => {
      if (!document.hidden) void tick()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [adoptWall])

  // Leaving edit mode applies whatever arrived while editing
  useEffect(() => {
    if (!editMode && wallConflict) void loadWall()
  }, [editMode, wallConflict, loadWall])

  // The settings page's theme switch edits the same config; it announces the choice and this component
  // owns the state (and therefore the write) — otherwise the next boot would read the file back.
  useEffect(() => {
    const onTheme = (event: Event) => {
      const mode = (event as CustomEvent<string>).detail
      if (mode === 'dark' || mode === 'light') setPrefs((p) => ({ ...p, theme: mode }))
    }
    window.addEventListener(PANEL_THEME_EVENT, onTheme)
    return () => window.removeEventListener(PANEL_THEME_EVENT, onTheme)
  }, [])

  // The settings page owns a skin picker too; same contract as the theme switch above.
  useEffect(() => {
    const onSkin = (event: Event) => {
      const skin = (event as CustomEvent<string>).detail
      if (SKINS.includes(skin as ThemeSkin)) setPrefs((p) => ({ ...p, skin: skin as ThemeSkin }))
    }
    window.addEventListener(PANEL_SKIN_EVENT, onSkin)
    return () => window.removeEventListener(PANEL_SKIN_EVENT, onSkin)
  }, [])

  // Load the current hotkey from the shell
  useEffect(() => {
    let active = true
    void tauriBridge.getHotkey().then((hk) => {
      if (active) setHotkey(hk)
    })
    return () => {
      active = false
    }
  }, [])

  // Change the hotkey: prompt for input → ask the Rust side to register it (on failure the old
  // hotkey stays and the user is told)
  const editHotkey = async () => {
    const next = await uiPrompt({
      title: t('app.hotkeyTooltip'),
      message: t('app.hotkeyPrompt'),
      defaultValue: hotkey,
    })
    if (!next || next.trim() === hotkey) return
    try {
      const saved = await tauriBridge.setHotkey(next.trim())
      setHotkey(saved)
      setHotkeyError('')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setHotkeyError(msg)
      await uiAlert({ message: t('app.hotkeySetFailed', { message: msg, hotkey }) })
    }
  }

  const refresh = useCallback(async () => {
    // Plugin declarations (which plugin produces which cells) are only used for widget-library
    // grouping. Read them alongside `/api/tools`; a failure there must not fail the tool list.
    void pluginConfigs
      .list()
      .then((res) => {
        const capEntries: PluginConfigTool[] = (res.capabilities ?? []).map((c) => ({
          id: c.id,
          name: c.name,
          icon: c.icon,
          config: [],
          tiles: c.tiles,
        }))
        setPlugins([...res.plugins, ...capEntries])
      })
      .catch(() => {
        /* widget-library grouping degrades; other views are unaffected */
      })
    try {
      const res = await api.tools()
      setTools(res.tools)
      setError('')
      setErrorHint('')
      return true
    } catch (e) {
      // ApiError's hint is the "what to do" (the next step when the backend is down or stuck);
      // show it next to the message
      setError(e instanceof Error ? e.message : String(e))
      setErrorHint(e instanceof ApiError ? e.hint : '')
      return false
    }
  }, [])

  // The desktop shell has a cold-start race: Rust spawns the backend on a background thread
  // (uvicorn needs 2–4s to listen) while the webview loads immediately → the first request is
  // refused. Retry a few times in the background instead of reporting "backend still starting" as
  // an error. The browser build has no such race (the backend is started externally), so no retry.
  useEffect(() => {
    let cancelled = false
    const attempt = async (left: number) => {
      if (cancelled) return
      const ok = await refresh()
      if (!ok && !cancelled && left > 0) {
        setTimeout(() => void attempt(left - 1), 700)
      }
    }
    void attempt(isTauri() ? 8 : 0)
    return () => {
      cancelled = true
    }
  }, [refresh])

  // Sync the window mode on view changes (the settings view keeps workbench dimensions)
  useEffect(() => {
    if (isTauri()) {
      if (viewMode === 'launcher') {
        void tauriBridge.setWindowMode('search')
      } else {
        void tauriBridge.setWindowMode('tool')
      }
    }
  }, [viewMode])

  // View ↔ URL: the settings page is addressable (?view=settings&section=hotkeys) and a standalone
  // page's view parameter must survive (otherwise a browser refresh drops back to the workbench —
  // fatal for the second-screen page); other views clear these params.
  // If the URL cannot be changed (custom protocol), skip silently; view state still works.
  useEffect(() => {
    try {
      const url = new URL(window.location.href)
      if (viewMode === 'settings') {
        url.searchParams.set('view', 'settings')
        url.searchParams.set('section', settingsSection)
      } else {
        url.searchParams.delete('view')
        url.searchParams.delete('section')
      }
      window.history.replaceState(null, '', url.toString())
    } catch {
      /* ignore */
    }
  }, [viewMode, settingsSection])

  const togglePin = async () => {
    const next = !isPinned
    setIsPinned(next)
    await tauriBridge.setPinned(next)
  }

  // —— Panel customization: theme / cell size / cell visibility. The state lives here (the theme goes
  // on <html data-theme>, so it has to be outermost) and is mirrored into the wall's config files by the
  // effect above; size and visibility keys are **wall item ids** (the bento layout only serves that wall).
  const setTheme = (theme: ThemeMode) => setPrefs((p) => ({ ...p, theme }))

  /** Palette on top of the mode (see theme-skins.css); persisted as `appearance.skin` in wall.yaml */
  const setSkin = (skin: ThemeSkin) => setPrefs((p) => ({ ...p, skin }))

  /**
   * Record a size preference for one cell. `null` = clear it (back to "height follows content").
   * Presence of the entry is the test for "the user has chosen a size": present = respect it,
   * absent = auto height.
   */
  const setCardSize = (id: string, size: CardSize | null) =>
    setPrefs((p) => {
      const sizes = { ...p.sizes }
      if (size) sizes[id] = size
      else delete sizes[id]
      return { ...p, sizes }
    })

  /**
   * Toggle whether a widget is on the desktop (`hidden`).
   *
   * **This must use a functional update**: `removeToLibrary` / `addFromLibrary` write `layout` and
   * then `hidden` within the same frame. Reading the closed-over `prefs` and calling
   * `setPrefs({...prefs, hidden})` would overwrite the layout written just before with the **old
   * snapshot** (measured: layout keys became 0, removing one widget reflowed the whole wall).
   */
  const toggleCardHidden = (id: string) =>
    setPrefs((p) => ({
      ...p,
      hidden: p.hidden.includes(id)
        ? p.hidden.filter((x) => x !== id)
        : [...p.hidden, id],
    }))

  const resetPrefs = () => {
    setPrefs(DEFAULT_PREFS)
    setCustomizeOpen(false)
  }

  /**
   * The wall page (browser only: the desktop shell opens the wall in the browser instead of rendering it).
   * Its page header carries the wall's own bar instead of a title + description.
   */
  const wallPage = !isTauri() && active === 'dashboard'

  /** Handed to the wall header's controls (App owns the state: the theme must land on <html data-theme>, so it has to live at the outermost level) */
  const wallCustomize: WallCustomize = {
    prefs,
    editMode,
    setEditMode,
    open: customizeOpen,
    setOpen: setCustomizeOpen,
    onTheme: setTheme,
    onSkin: setSkin,
    onSize: setCardSize,
    onToggleHidden: toggleCardHidden,
    onReset: resetPrefs,
    // Layout and folders go through the same prefs pipeline: the debounced save above splits them into
    // `wall.layout.json` (coordinates are the app's own state, never hand-edited)
    onLayout: (layout) => setPrefs((p) => ({ ...p, layout })),
    onOrder: (order) => setPrefs((p) => ({ ...p, order })),
    onFolders: (folders) => setPrefs((p) => ({ ...p, folders })),
    // Regions: create / rename / delete / resize write the whole list; moving one also writes the
    // cards it carries, in the **same** state update (two updates would save two inconsistent files)
    onRegions: (regions) => setPrefs((p) => ({ ...p, regions })),
    // Membership is declared state: a drop writes it here. There is no "and the group grows to hold it"
    // step any more — a group's size *is* its contents, so there is nothing to keep in sync.
    onGroups: (groups) => setPrefs((p) => ({ ...p, groups })),
    // P2: packing mode (compact/free) — same lifecycle as layout, "reset" returns to compact too
    onPacking: (packing) => setPrefs((p) => ({ ...p, packing })),
    // —— Pages are the user's: add an empty one, rename, delete (its cards go back to the library) and
    //    reorder. Every move remaps the stored `page` numbers in the same state update, so nothing is
    //    ever left pointing at a page that no longer exists.
    onPages: (pages) => setPrefs((p) => ({ ...p, pages })),
    onPageMode: (pageMode) => setPrefs((p) => ({ ...p, pageMode })),
    onPageNav: (pageNav) => setPrefs((p) => ({ ...p, pageNav })),
    onPageNavAlign: (pageNavAlign) => setPrefs((p) => ({ ...p, pageNavAlign })),
    onPageLabel: (pageLabel) => setPrefs((p) => ({ ...p, pageLabel })),
    onPageRows: (pageRows) => setPrefs((p) => ({ ...p, pageRows })),
    onDeletePage: (index) =>
      setPrefs((p) => {
        const gone = Object.entries(p.layout)
          .filter(([, entry]) => entry.page === index)
          .map(([id]) => id)
        const layout: Record<string, WallLayoutEntry> = {}
        for (const [id, entry] of Object.entries(p.layout)) {
          if (entry.page === index) continue
          layout[id] = { ...entry, page: entry.page > index ? entry.page - 1 : entry.page }
        }
        // Groups are per page as well: the ones on the deleted page go with it (and their membership
        // with them), the rest shift down. A group left on its old index draws an empty block on
        // someone else's page while its cards fall out of it.
        const goneRegions = new Set(p.regions.filter((r) => r.page === index).map((r) => r.id))
        const regions = p.regions
          .filter((r) => r.page !== index)
          .map((r) => (r.page > index ? { ...r, page: r.page - 1 } : r))
        const groups = Object.fromEntries(
          Object.entries(p.groups).filter(([, rid]) => !goneRegions.has(rid)),
        )
        return {
          ...p,
          pages: p.pages.filter((_, i) => i !== index),
          hidden: [...new Set([...p.hidden, ...gone])],
          layout,
          regions,
          groups,
        }
      }),
    onMovePage: (from, to) =>
      setPrefs((p) => {
        if (from === to) return p
        const pages = [...p.pages]
        const [moved] = pages.splice(from, 1)
        pages.splice(to, 0, moved)
        const remap = (page: number): number => {
          if (page === from) return to
          // Moving left: everything the moved page jumped over shifts one to the right. `to <= page` (not
          // `to < page`) is the point — with `to < page` the page already sitting at `to` kept its index
          // and merged into the page that took that slot (reported: 把「重要信息」拖到「服务状态」左边，
          // 服务状态变空，所有卡都到重要信息里去了).
          if (to < from && page >= to && page < from) return page + 1
          if (from < to && page > from && page <= to) return page - 1
          return page
        }
        const layout: Record<string, WallLayoutEntry> = {}
        for (const [id, entry] of Object.entries(p.layout)) layout[id] = { ...entry, page: remap(entry.page) }
        // Groups travel with their page: their page number is the group's **home**, and a group left on
        // the old index drew an empty block there while its cards (page remapped) fell out of it and
        // mixed into the destination page's loose cards (reported: "卡片没有和页面一起走，而是变成
        // 不同页的卡片混在一起").
        const regions = p.regions.map((r) => ({ ...r, page: remap(r.page) }))
        return { ...p, pages, layout, regions }
      }),
    // The config lives in ~/.ihub/wall.yaml + wall.layout.json; these four carry its state into the wall
    wallPaths,
    wallWarnings,
    wallConflict,
    onReloadWall: () => void loadWall(),
  }

  const handleSelectTool = (toolId: string, queryArg?: string) => {
    if (isTauri() && toolId === 'dashboard') {
      void tauriBridge.openDashboardWeb()
      return
    }
    setWebLauncherOpen(false)
    setActive(toolId)
    viewModeRef.current = 'workbench'
    setViewMode('workbench')
    if (toolId !== 'dashboard') {
      window.history.pushState({}, '', `/apps/${toolId}${queryArg ? `?q=${encodeURIComponent(queryArg)}` : ''}`)
    } else {
      window.history.pushState({}, '', '/')
    }
    if (isTauri()) {
      void tauriBridge.setWindowMode('tool')
    }
  }

  const handleBackToLauncher = () => {
    if (!isTauri()) {
      setLauncherNonce((n) => n + 1)
      setWebLauncherOpen(true)
      return
    }
    viewModeRef.current = 'launcher'
    setViewMode('launcher')
    window.history.pushState({}, '', '/')
    void tauriBridge.setWindowMode('search')
  }

  // Open settings (remembering the source view so "back" returns there); passing a section jumps
  // straight to it
  const openSettings = useCallback((section?: string) => {
    const cleanSection = typeof section === 'string' ? section : undefined
    // Update the ref synchronously before setViewMode: the tray menu's "Settings" emits
    // `ihub:open-settings` and shows/focuses the window in the same burst, so `tauri://focus` can
    // arrive before React commits. Without this, `onWindowFocusChanged` sees the stale viewMode
    // ('launcher' / 'workbench') and immediately bounces the window back to the launcher.
    viewModeRef.current = 'settings'
    setWebLauncherOpen(false)
    if (cleanSection) setSettingsSection(cleanSection)
    setViewMode((current) => {
      if (current !== 'settings') {
        settingsReturnView.current = current === 'launcher' ? 'launcher' : 'workbench'
      }
      return 'settings'
    })
    window.history.pushState(
      {},
      '',
      cleanSection ? `/settings?section=${encodeURIComponent(cleanSection)}` : '/settings',
    )
  }, [])

  /**
   * A plugin can also be installed / removed / disabled **outside this window** — a `ihub plugin install`
   * in a terminal, another agent dropping a directory into `<config>/plugins/`, a `disabled` file toggled
   * by hand. The backend notices by itself (it rebuilds the adapter registry) and this poll is what makes
   * that visible: the sidebar, the launcher and the deep-link fallback all render `/api/tools`.
   *
   * Fifteen seconds is the compromise — invisible while you work, short enough that "I installed it" and
   * "it is in the list" feel like one action. The list is a few kilobytes and the poll is paused while the
   * page is hidden. Failures stay silent by design: a backend restart must not turn a working wall into an
   * error screen (the explicit reloads — opening the app, leaving settings — still report errors).
   */
  useEffect(() => {
    let cancelled = false
    const toolsSignature = (list: Tool[]) =>
      list.map((item) => `${item.id}:${item.name}:${item.status}:${item.ready ? 1 : 0}:${item.icon}`).join('|')
    const tick = async () => {
      if (document.hidden || cancelled) return
      const [toolsRead, pluginsRead] = await Promise.allSettled([api.tools(), pluginConfigs.list()])
      if (cancelled) return
      if (toolsRead.status === 'fulfilled') {
        let changed = false
        setTools((prev) => {
          if (toolsSignature(prev) === toolsSignature(toolsRead.value.tools)) return prev
          changed = true
          return toolsRead.value.tools
        })
        // Hand the wall its cue: new plugin cells are already in /api/dashboard/cells, the wall's own
        // poll just follows `next_refresh_in` (up to 60s) and would look broken in the meantime.
        if (changed) setRegistryNonce((n) => n + 1)
      }
      if (pluginsRead.status === 'fulfilled') {
        const res = pluginsRead.value
        const next: PluginConfigTool[] = [
          ...res.plugins,
          ...(res.capabilities ?? []).map((c) => ({
            id: c.id,
            name: c.name,
            icon: c.icon,
            config: [],
            tiles: c.tiles,
          })),
        ]
        setPlugins((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
      }
      /* rejected reads: backend restarting or offline — keep the list we have */
    }
    const handle = window.setInterval(() => void tick(), 15_000)
    const onVisible = () => {
      if (!document.hidden) void tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(handle)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  /**
   * A tool can disappear while its page is open (the plugin was uninstalled, or disabled from a
   * terminal). Falling back to the landing view beats leaving the user on a dead page that says the tool
   * has no panel. Only *removals* trigger this: a deep link to an unknown id keeps its honest "no panel
   * yet" screen.
   */
  const knownToolIds = useRef<string[]>([])
  useEffect(() => {
    const ids = tools.map((tool) => tool.id)
    const before = knownToolIds.current
    knownToolIds.current = ids
    if (before.length > 0 && before.includes(active) && !ids.includes(active)) {
      setActive(isTauri() ? (ids[0] ?? 'vitals') : 'dashboard')
      window.history.pushState({}, '', '/')
    }
  }, [tools, active])

  // Return from settings to the source view (window sizing is synced by the viewMode effect above)
  const closeSettings = useCallback(() => {
    viewModeRef.current = settingsReturnView.current
    setViewMode(settingsReturnView.current)
    window.history.pushState({}, '', '/')
    // The settings page can install / remove / enable / disable plugins, and the sidebar + launcher
    // render `/api/tools`: re-read it on the way back, otherwise the workbench still lists a plugin
    // that is no longer there (the backend has already rebuilt its registry).
    void refresh()
  }, [refresh])

  // "Settings" in the tray menu: the Rust side emits 'ihub:open-settings' with a section id (before
  // showing the panel, so the switch lands before the focus event), and this switches the panel to the
  // settings view (the ?view=settings deep link is the other path, meant for external scripts).
  // The event payload is the section id; unknown ids fall back to the first section in the Settings
  // shell.
  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined
    void listen<string>('ihub:open-settings', (event) => {
      openSettings(event.payload || undefined)
    })
      .then((stop) => {
        if (cancelled) stop()
        else unlisten = stop
      })
      .catch((e) => console.warn('failed to subscribe to tray settings events:', e))
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [openSettings])

  // Keyboard shortcuts: Cmd+P toggles pin, Cmd+K brings up search, Cmd+, opens settings, ESC goes
  // back / exits.
  //
  // Input controls inside a settings section (e.g. hotkey recording) can claim a key by calling
  // preventDefault() on the event — this handler skips an already-handled ESC so it does not get in
  // the way.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        void togglePin()
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault()
        toggleSidebar()
      } else if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        openSettings()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        // ⌘K means "search now": start a clean session even if the launcher was already open
        setLauncherNonce((n) => n + 1)
        if (!isTauri()) {
          setWebLauncherOpen((open) => !open)
        } else if (viewMode === 'launcher') {
          handleBackToLauncher()
        } else {
          viewModeRef.current = 'launcher'
          setViewMode('launcher')
        }
      } else if (e.key === 'Escape') {
        if (!isTauri() && webLauncherOpen) {
          if (!e.defaultPrevented) {
            e.preventDefault()
            setWebLauncherOpen(false)
          }
        // While edit mode is on, ESC only leaves edit mode — don't also drop the workbench back to
        // the launcher
        } else if (editMode) {
          e.preventDefault()
          setEditMode(false)
        } else if (customizeOpen) {
          e.preventDefault()
          setCustomizeOpen(false)
        } else if (viewMode === 'settings') {
          const target = e.target as HTMLElement | null
          const editing =
            !!target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.isContentEditable)
          if (!e.defaultPrevented && !editing) {
            e.preventDefault()
            closeSettings()
          }
        } else if (viewMode === 'workbench' && isTauri()) {
          e.preventDefault()
          handleBackToLauncher()
        } else if (viewMode === 'launcher' && isTauri() && !e.defaultPrevented) {
          // `!e.defaultPrevented`: the launcher closes its own layers first (output panel → command
          // line → empty), and hiding the window under it would make Escape look broken.
          e.preventDefault()
          void tauriBridge.hideWindow()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [viewMode, isPinned, customizeOpen, editMode, webLauncherOpen, openSettings, closeSettings, toggleSidebar])

  // Bringing the hidden window back (global hotkey / tray) is a **new launcher session**, not a
  // resume: the previous command line and its output panel must not greet the next invocation.
  // Settings is exempt (a long form) and a pinned window is a persistent surface by definition.
  //
  // Window-level focus, not DOM focus: the DOM event also fires when focus moves into a plugin
  // `iframe` or when the window is resized (opening a tool calls setWindowMode), which used to
  // throw the user out of the workbench right after opening a plugin panel.
  useEffect(() => {
    if (!isTauri() || isPinned) return
    let stop: (() => void) | undefined
    let cancelled = false
    void tauriBridge
      .onWindowFocusChanged((focused) => {
        if (!focused) return
        setLauncherNonce((n) => n + 1)
        if (viewModeRef.current === 'settings') return // a long form is not a launcher session
        // Back to the search surface: URL and shell window mode follow, exactly like "back to launcher"
        viewModeRef.current = 'launcher'
        window.history.pushState({}, '', '/')
        void tauriBridge.setWindowMode('search')
        setViewMode('launcher')
      })
      .then((unlisten) => {
        if (cancelled) unlisten()
        else stop = unlisten
      })
    return () => {
      cancelled = true
      stop?.()
    }
  }, [isPinned])

  // The bento overview form has moved entirely into the wall module (see components/Dashboard.tsx):
  // there is no grid branch here anymore; the workbench is always "one tool per page".

  const builtinToolItems: BuiltinToolItem[] = [
    // Built-in host mechanism: Scheduler (not in /api/tools, always searchable in Launcher)
    {
      id: 'scheduler',
      name: t('cards.scheduler.title'),
      icon: 'scheduler',
      description: '',
      keywords: toolKeywords('scheduler') ?? 'cron schedule scheduler',
      ready: true,
      status: '',
      command: 'schedule',
    },
    ...tools
      // §9-2 / D2: dashboard is retired from the visible list — the desktop is reached via the
      // sidebar's "🏠 Desktop" and the launcher's "open desktop" entry
      .filter((tool) => tool.id !== 'dashboard')
      .map((tool) => ({
        id: tool.id,
        name: tool.name,
        icon: tool.icon,
        description: tool.description,
        keywords: toolKeywords(tool.id) ?? tool.keywords ?? tool.name,
        ready: tool.ready,
        status: tool.status,
        command: tool.command,
      })),
  ]

  const current = tools.find((t) => t.id === active)
  // A plugin that ships `presentation.panel` gets its own screen (an iframe served by the host);
  // `panelUrl` is undefined for every tool without one, including the core React panels. It must go
  // through `apiUrl()`: the desktop shell's page origin is `tauri://localhost`, where a relative
  // `/api/...` is answered with `index.html` + 200 — the panel would silently load the app itself.
  const panelUrl = current?.panel ? apiUrl(current.panel) : undefined
  /**
   * Reachability **probe** for `panelUrl` — advisory, never a gate.
   *
   * A panel that cannot load is a blank box, and that is exactly how a WebKit-only failure looked for
   * hours (the origin resolved to `::1`, the GUI listened on IPv4 only, so the request never left the
   * app — see `server/_loopback6.py`). A failing iframe still fires `load` (it renders an error page),
   * so the element cannot report it; a `no-cors` GET can, and its failure is worth showing.
   *
   * But the probe must not decide whether the frame is mounted: it is one request through this
   * engine's fetch stack (CSP, mixed content, an extension…), and a false negative would hide a panel
   * that works. So the iframe is always rendered and a failed probe only adds a banner above it —
   * measured once with a `tauri://` page whose CSP predated the panel origin: the probe failed, the
   * frame would have loaded.
   */
  const [panelState, setPanelState] = useState<'loading' | 'ok' | 'failed'>('ok')
  const [panelAttempt, setPanelAttempt] = useState(0)
  /** Why the probe failed (CSP, network, …): printed in the failure card, never swallowed */
  const [panelError, setPanelError] = useState('')
  useEffect(() => {
    if (!panelUrl) return
    let cancelled = false
    setPanelState('loading')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PANEL_LOAD_TIMEOUT_MS)
    fetch(panelUrl, { mode: 'no-cors', cache: 'no-store', signal: controller.signal })
      .then(() => {
        if (!cancelled) setPanelState('ok')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setPanelError(err instanceof Error ? err.message : String(err))
        setPanelState('failed')
      })
      .finally(() => {
        clearTimeout(timer)
      })
    return () => {
      cancelled = true
      clearTimeout(timer)
      controller.abort()
    }
  }, [panelUrl, panelAttempt])

  // Deep-linking to a panel that is not in /api/tools (the wall) leaves current undefined — fall
  // back to the card registry for the header title/icon so the h1 is never empty (same copy as the
  // card header).
  const activeSpec = cardSpec(active)

  const webLauncherModal = !isTauri() && webLauncherOpen && (
    <div
      className={`fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 ${
        webLauncherPinned ? 'pointer-events-none' : 'bg-black/50 backdrop-blur-[2px]'
      }`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !webLauncherPinned) setWebLauncherOpen(false)
      }}
    >
      <div
        className={`pointer-events-auto w-full max-w-[680px] h-[540px] max-h-[76vh] rounded-[var(--radius-lg)] shadow-2xl overflow-hidden border ${
          webLauncherPinned ? 'border-[var(--ink-accent)]' : 'border-[var(--ink-line-strong)]'
        }`}
      >
        <Launcher
          builtinTools={builtinToolItems}
          onSelectTool={handleSelectTool}
          resetNonce={launcherNonce}
          onClose={() => setWebLauncherOpen(false)}
          isPinned={webLauncherPinned}
          onTogglePin={() => setWebLauncherPinned((p) => !p)}
          apiError={error || hotkeyError}
          hotkey={hotkey}
          onEditHotkey={() => void editHotkey()}
          onOpenSettings={openSettings}
          theme={prefs.theme}
          onToggleTheme={() => setTheme(prefs.theme === 'dark' ? 'light' : 'dark')}
        />
      </div>
    </div>
  )

  // Launcher search view
  if (viewMode === 'launcher') {
    return (
      <div className="w-full h-full p-2 bg-transparent">
        <Launcher
          builtinTools={builtinToolItems}
          onSelectTool={handleSelectTool}
          resetNonce={launcherNonce}
          onClose={() => {
            if (isTauri()) {
              void tauriBridge.hideWindow()
            } else {
              // §9-1: the default landing spot when ESC exits the launcher = the desktop
              setActive('dashboard')
              setViewMode('workbench')
            }
          }}
          isPinned={isPinned}
          onTogglePin={togglePin}
          apiError={error || hotkeyError}
          hotkey={hotkey}
          onEditHotkey={() => void editHotkey()}
          onOpenSettings={openSettings}
          theme={prefs.theme}
          onToggleTheme={() => setTheme(prefs.theme === 'dark' ? 'light' : 'dark')}
        />
        <DialogHost />
      </div>
    )
  }

  // Settings view: category nav on the left, section content area on the right (ESC or the
  // top-left "back" button returns to the previous screen)
  if (viewMode === 'settings') {
    return (
      <>
        <Suspense
          fallback={
            // Same shell geometry as Settings itself (sidebar + main), so arriving on the view is a
            // filled frame instead of a white flash — the deep link `?view=settings` lands here first.
            <div className="ui-shell">
              <aside className="ui-sidebar" aria-hidden="true" />
              <main className="ui-main">
                <div className="ui-suspense px-6 pt-5" aria-busy="true" data-view-loading>
                  <Icon name="settings" className="ui-suspense__icon" />
                  {t('app.viewLoading')}
                </div>
              </main>
            </div>
          }
        >
          <Settings
            initialSection={settingsSection}
            onSectionChange={setSettingsSection}
            onBack={closeSettings}
            backLabel={
              settingsReturnView.current === 'launcher'
                ? t('app.backToLauncher')
                : t('app.backToWorkbench')
            }
          />
        </Suspense>
        {webLauncherModal}
        <DialogHost />
      </>
    )
  }

  const isDashboardEditing = !isTauri() && active === 'dashboard' && editMode
  const effectiveSidebarCollapsed = sidebarCollapsed && !isDashboardEditing
  // Core React panels do not depend on `/api/tools` (only the sidebar and plugin iframes do). Mount
  // them at once: `/api/tools` asks every plugin for its live status and can take seconds, and the
  // wall must start fetching its cells in parallel instead of waiting behind that probe.
  const corePanelActive = PANEL_TOOLS.includes(active)

  // Tool workbench mode (desktop by default: the wall's bento grid; the sidebar can be collapsed
  // for the full-screen wall)
  return (
    <div
      className={`ui-shell ${effectiveSidebarCollapsed ? 'ui-shell--collapsed-sidebar' : ''}`}
      data-workbench
    >
      {/* Unified sidebar: navigation normally, or Component Library + Appearance & Layout when editing the wall. */}
      {!effectiveSidebarCollapsed && (
        <aside
          className="ui-sidebar"
          data-edit-sidebar={isDashboardEditing ? '1' : undefined}
          aria-label={t('app.navMain')}
        >
        <div className="ui-sidebar__brand flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <img src="/favicon.svg" alt="" className="ui-sidebar__mark shrink-0" />
            <span className="ui-sidebar__name truncate">{appName}</span>
          </div>
          {!isDashboardEditing && (
            <button
              type="button"
              onClick={toggleSidebar}
              className="ui-btn ui-btn--ghost ui-btn--icon text-[var(--ink-text-3)] hover:text-[var(--ink-text)] shrink-0"
              title={t('app.collapseSidebarTooltip')}
              aria-label={t('app.collapseSidebar')}
            >
              <Icon name="sidebar" size={15} />
            </button>
          )}
        </div>

        <div
          ref={setSidebarEditHost}
          className={isDashboardEditing ? 'flex-1 min-h-0 flex flex-col' : 'hidden'}
        />

        {!isDashboardEditing && (
        <>
        <div className="ui-sidebar__body">
          <div className="space-y-0.5 pb-2">
            <button
              onClick={handleBackToLauncher}
              className="ui-nav__item"
              title={isTauri() ? t('app.searchTooltip') : t('app.launcherTooltip')}
            >
              <Icon name="search" className="ui-nav__icon" />
              <span className="ui-nav__label">{isTauri() ? t('app.search') : t('app.launcher')}</span>
              <kbd className="ui-kbd ui-nav__kbd">{isTauri() ? 'Esc' : '⌘K'}</kbd>
            </button>
            <button
              onClick={() => openSettings()}
              className="ui-nav__item"
              title={t('app.settingsTooltip')}
            >
              <Icon name="settings" className="ui-nav__icon" />
              <span className="ui-nav__label">{t('app.settings')}</span>
              <kbd className="ui-kbd ui-nav__kbd">⌘,</kbd>
            </button>
          </div>

          <div className="border-t border-[var(--ink-line)] pt-2 space-y-0.5">
            <button
              data-nav-desktop
              onClick={() => {
                if (isTauri()) {
                  void tauriBridge.openDashboardWeb()
                } else {
                  setActive('dashboard')
                }
              }}
              aria-current={!isTauri() && active === 'dashboard' ? 'page' : undefined}
              title={isTauri() ? t('dashboard.openInBrowserTooltip') : t('app.desktopTooltip')}
              className="ui-nav__item"
            >
              <Icon name="home" className="ui-nav__icon" />
              <span className="ui-nav__label">{t('app.desktop')}</span>
              {isTauri() && <Icon name="external" size={12} className="ml-auto text-[var(--ink-text-3)]" />}
            </button>
            <button
              data-nav-scheduler
              onClick={() => setActive('scheduler')}
              aria-current={active === 'scheduler' ? 'page' : undefined}
              title={t('cards.scheduler.title')}
              className="ui-nav__item"
            >
              <Icon name="scheduler" className="ui-nav__icon" />
              <span className="ui-nav__label">{t('cards.scheduler.title')}</span>
            </button>
          </div>

          <nav className="pt-2" aria-label={t('app.tools')}>
            <div className="ui-nav__group">{t('app.tools')}</div>
            <div className="space-y-0.5">
              {tools
                .filter((tool) => tool.id !== 'dashboard')
                .map((tool) => {
                  const tone = statusTone(tool.ready, tool.status)
                  return (
                    <button
                      key={tool.id}
                      onClick={() => setActive(tool.id)}
                      aria-current={active === tool.id ? 'page' : undefined}
                      title={`${tool.name} · ${tool.status}`}
                      className="ui-nav__item"
                    >
                      <ToolIcon icon={tool.icon} fallback="plugin" size={16} />
                      <span className="ui-nav__label">{tool.name}</span>
                      <StatusDot tone={tone === 'ok' ? 'ok' : 'warn'} title={tool.status} />
                    </button>
                  )
                })}
              {tools.length === 0 && !error && (
                <div className="ui-meta px-2 py-2 hidden md:block">{t('app.connecting')}</div>
              )}
            </div>
          </nav>
        </div>

        {(isTauri() || error) && (
          <div className="ui-sidebar__foot">
            {error ? (
              <span className="text-[var(--ink-warn-text)]">{t('app.backendDisconnected')}</span>
            ) : (
              <span className="ui-mono">127.0.0.1:8790</span>
            )}
            {isTauri() && (
              <span className="ui-mono" title={t('app.hotkeyTooltip')}>
                {formatHotkey(hotkey)}
              </span>
            )}
          </div>
        )}
        </>
        )}
      </aside>
      )}

      {/* data-wall-tool = 「这一页是墙面」，与侧栏开合无关：画布宽度与页头对齐都从 bento.css 的
          --wall-canvas / --wall-inset 算，那两个变量按侧栏状态取值 */}
      <main
        className="ui-main"
        data-wall-page={effectiveSidebarCollapsed && active === 'dashboard' ? '' : undefined}
        data-wall-tool={wallPage ? '' : undefined}
      >
        <header className="ui-pagehead">
          {/* 折叠侧栏时的左上角：展开按钮 + 品牌（图标 + 名字），跟展开后侧栏左上角是同一块内容 */}
          {effectiveSidebarCollapsed && (
            <>
              {/* 折叠时先把「开关」放回最左边：侧栏图标是这套界面里唯一表示这件事的图形，
                  而品牌名本身看不出能不能点（它只是身份）。两者并排，跟展开后左上角那一块同构。 */}
              <button
                type="button"
                onClick={toggleSidebar}
                className="ui-btn ui-btn--ghost ui-btn--icon ui-pagehead__expand"
                title={t('app.expandSidebarTooltip')}
                aria-label={t('app.expandSidebar')}
              >
                <Icon name="sidebar" size={16} />
              </button>
              <span className="ui-pagehead__brand" aria-hidden="true">
                <img src="/favicon.svg" alt="" />
                <span className="ui-pagehead__name">{appName}</span>
              </span>
            </>
          )}
          {wallPage ? (
            /* 信息墙：这一页的页头**就是墙自己那一行**（格数 / 生成时间 / 编辑 / 刷新）—— Dashboard 把
               这些节点 portal 进来，所以只有一行，也不再重复一个「桌面」标题和一句自述（墙里的卡片
               自己说明自己）。两个空槽位没有内容时不留空白：flex 的 gap 只在有子元素时生效。 */
            <div className="ui-pagehead__wall" data-pagehead-meta />
          ) : (
            <>
              <h1 className="ui-pagehead__title">
                <ToolIcon
                  icon={current ? current.icon : activeSpec.icon}
                  fallback="plugin"
                  size={16}
                  className="ui-pagehead__icon"
                />
                <span>{activeSpec.title ?? current?.name ?? t('app.workbench')}</span>
              </h1>
              <span className="ui-pagehead__desc hidden md:block">
                {current?.description ?? ''}
              </span>
              {current && (
                <span
                  className={`ui-badge shrink-0 ui-badge--${statusTone(current.ready, current.status) === 'ok' ? 'ok' : 'warn'}`}
                  title={current.status}
                >
                  <StatusDot
                    tone={statusTone(current.ready, current.status) === 'ok' ? 'ok' : 'warn'}
                  />
                  <span className="max-w-[14em] truncate">{current.status}</span>
                </span>
              )}
            </>
          )}

          <div className="ui-pagehead__actions">
            {wallPage && <div className="ui-pagehead__wall-actions" data-pagehead-actions />}
            {/* Theme toggle: day / night */}
            <button
              onClick={() => setTheme(prefs.theme === 'dark' ? 'light' : 'dark')}
              className="ui-btn ui-btn--ghost ui-btn--icon"
              title={prefs.theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
              aria-label={t('app.toggleTheme')}
            >
              <Icon name={prefs.theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>

            {/* Pin: a pinned window does not hide on focus loss ("stick to the desktop" in the shell) */}
            {isTauri() && (
              <button
                onClick={togglePin}
                aria-pressed={isPinned}
                title={isPinned ? t('app.pinnedTooltip') : t('app.pinTooltip')}
                className={`ui-btn ui-btn--ghost hidden md:inline-flex ${isPinned ? 'ui-btn--on' : ''}`}
              >
                <Icon name={isPinned ? 'pin' : 'pinOff'} />
                <span>{isPinned ? t('app.pinned') : t('app.pin')}</span>
              </button>
            )}

            <button
              onClick={handleBackToLauncher}
              className="ui-btn ui-btn--ghost"
              title={t('app.backToLauncherTooltip')}
            >
              <Icon name="search" />
              <span>{t('app.launcher')}</span>
            </button>

            {isTauri() && (
              <button
                onClick={() => tauriBridge.hideWindow()}
                className="ui-btn ui-btn--ghost ui-btn--icon"
                title={t('app.hideWindow')}
                aria-label={t('app.hideWindow')}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        </header>

        {error && (
          <div className="px-4 md:px-6 pt-4 md:pt-5">
            <CardState
              kind="error"
              hint={
                errorHint || (
                  <>
                    {t('app.backendHint')}
                    <code className="font-mono">uv run ihub gui</code>
                  </>
                )
              }
            >
              {error}
            </CardState>
          </div>
        )}

        {/* Tool page: the sidebar is tabs and only the current tool is mounted — changing pages is a
            page change, not scrolling to another spot on one long page. Plugin pages wait for the
            tool list (it carries their panel URL); core panels mount immediately, so the wall's
            cell request runs alongside `/api/tools` instead of after it. The bento grid only exists
            on the wall page (Dashboard lays it out). */}
        <section className="tool-page" data-tool-page={active}>
          {tools.length === 0 && !error && !corePanelActive ? (
            <CardState kind="loading">{t('app.connectingLong')}</CardState>
          ) : (
            <>
              {!isTauri() && active === 'dashboard' && (
                <Dashboard
                  customize={wallCustomize}
                  tools={tools}
                  plugins={plugins}
                  registryNonce={registryNonce}
                  onOpenTool={handleSelectTool}
                  sidebarEditHost={sidebarEditHost}
                />
              )}
              {/* Lazy tool pages share one boundary: the fallback is the same loading card the shell
                  already shows while the tool list arrives, so a page change stays inside the tool
                  area (no layout jump, no blank screen). */}
              <Suspense fallback={<CardState kind="loading">{t('app.loadingPanel')}</CardState>}>
                {active === 'scheduler' && <Scheduler />}
                {active === 'rss' && <Rss />}
                {active === 'vitals' && <Vitals />}
              </Suspense>
              {active === 'services' && <Services />}
              {active === 'links' && <Links />}
              {/* A plugin that ships `presentation.panel` brings its own screen: the host serves one
                  HTML file and shows it in an iframe, so a third-party tool needs no build step here.
                  Tools with neither a core panel nor a declared one say so. */}
              {panelUrl && panelState === 'failed' && (
                <div className="panel-warn" data-panel-warn role="status">
                  <span>{t('app.panelFailed', { url: panelUrl })}</span>
                  {panelError && (
                    <span className="ui-meta" data-panel-error>
                      {panelError}
                    </span>
                  )}
                  <button
                    type="button"
                    data-panel-retry
                    onClick={() => {
                      setPanelAttempt((n) => n + 1)
                    }}
                    className="ui-btn"
                  >
                    {t('common.retry')}
                  </button>
                </div>
              )}
              {panelUrl && (
                <iframe
                  // Remount on language change: a panel reads the UI language once at load, so a
                  // stale frame would keep the old language (and old server-rendered labels) until
                  // the user reopens the tool.
                  key={`${panelUrl}::${lang}::${panelAttempt}`}
                  src={panelUrl}
                  title={current?.name ?? active}
                  className="tool-panel-frame"
                  data-panel-src={panelUrl}
                  onLoad={() => setPanelState('ok')}
                />
              )}
              {!PANEL_TOOLS.includes(active) && !panelUrl && (
                <CardState kind="empty">{t('app.noPanel')}</CardState>
              )}
            </>
          )}
        </section>
      </main>
      {webLauncherModal}
      <DialogHost />
    </div>
  )
}
