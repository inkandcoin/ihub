import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  api,
  ApiError,
  pluginConfigs,
  setManagementToken,
  settings as settingsApi,
  type PluginConfigTool,
  type Tool,
  type WallLayoutEntry,
  type WallResult,
} from './api'
import { useAppName } from './appName'
import { formatHotkey, desktopBridge } from './desktopBridge'
import { parsePopoutRequest, resolvePluginPopoutUrl } from './quickPanelBridge'
import Launcher, { type BuiltinToolItem } from './components/Launcher'
import DialogHost from './components/DialogHost'
import type { WallCustomize } from './components/Dashboard'
import { BrandMark } from './components/icons/BrandMark'
import { Icon } from './components/icons/Icon'
import { ToolIcon } from './components/icons/ToolIcon'

const ClipboardPanel = lazy(() => import('./components/ClipboardPanel'))
const Dashboard = lazy(() => import('./components/Dashboard'))
const Settings = lazy(() => import('./components/Settings'))
import {
  DEFAULT_PREFS,
  PANEL_SKIN_EVENT,
  PANEL_THEME_EVENT,
  clearPrefsPending,
  loadPrefs,
  markPrefsPending,
  sanitizePrefs,
  savePrefs,
  toWallSnapshot,
  type CardSize,
  type PackingMode,
  type PanelPrefs,
  type ThemeMode,
  type ThemeSkin,
  type WallFolder,
  type WallRegion,
} from './panelPrefs'
import { useI18n } from './i18n'
import { buildThemeMessage } from './themeBridge'
import { matchScore } from './searchUtils'
import { apiUrl } from './backendUrl'
import { moveRegionToPage } from './wallGroups'

type ViewMode = 'launcher' | 'workbench' | 'settings'

function initialViewMode(): ViewMode {
  if (typeof window === 'undefined') return 'workbench'
  const view = new URLSearchParams(window.location.search).get('view')
  if (view === 'launcher') return 'launcher'
  if (view === 'settings') return 'settings'
  return 'workbench'
}

type SettingsTabId = 'general' | 'plugins' | 'capsules' | 'system'

/** Canonical URL for a workbench / settings view (null = leave launcher URL alone). */
function urlForState(viewMode: ViewMode, toolId: string, settingsTab: SettingsTabId): string | null {
  if (viewMode === 'launcher') return null
  if (viewMode === 'settings') {
    return settingsTab === 'general' ? '/?view=settings' : `/?view=settings&tab=${encodeURIComponent(settingsTab)}`
  }
  return toolId === 'dashboard' ? '/' : `/?tool=${encodeURIComponent(toolId)}`
}

/** Restore view/tool/tab state from the browser URL (used by popstate for Back/Forward). */
function stateFromUrl(): { viewMode: ViewMode; toolId: string; settingsTab: SettingsTabId } {
  const params = new URLSearchParams(window.location.search)
  const view = params.get('view')
  const viewMode: ViewMode = view === 'settings' ? 'settings' : view === 'launcher' ? 'launcher' : 'workbench'
  return { viewMode, toolId: params.get('tool') || 'dashboard', settingsTab: initialSettingsTab() }
}
function initialSettingsTab(): SettingsTabId {
  if (typeof window === 'undefined') return 'general'
  const t = new URLSearchParams(window.location.search).get('tab')
  if (t === 'capsules' || t === 'plugins' || t === 'system') return t
  return 'general'
}

export default function App() {
  const { t, lang, setLang } = useI18n()
  const appName = useAppName()

  const [viewMode, setViewMode] = useState<ViewMode>(initialViewMode)
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(initialSettingsTab)
  const [activeToolId, setActiveToolId] = useState<string>(() => {
    if (typeof window === 'undefined') return 'dashboard'
    return new URLSearchParams(window.location.search).get('tool') || 'dashboard'
  })
  const panelIframeRef = useRef<HTMLIFrameElement>(null)
  const [panelFrameLayout, setPanelFrameLayout] = useState<{ mode: 'flow' | 'app'; height?: number; bg?: string } | null>(null)
  const [toolMenuOpen, setToolMenuOpen] = useState(false)
  const [toolMenuQuery, setToolMenuQuery] = useState('')
  const toolMenuRef = useRef<HTMLDivElement>(null)
  const [launcherSubTool, setLauncherSubTool] = useState<string | null>(null)
  const [nativeLauncherPinned, setNativeLauncherPinned] = useState(false)
  const [webLauncherOpen, setWebLauncherOpen] = useState(false)
  const [webLauncherPinned, setWebLauncherPinned] = useState(false)
  const [launcherNonce, setLauncherNonce] = useState(0)
  const [pairOpen, setPairOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    return new URLSearchParams(window.location.search).get('pair') === '1'
  })
  const [pairTokenInput, setPairTokenInput] = useState('')
  const [pairError, setPairError] = useState('')
  const [pairBusy, setPairBusy] = useState(false)
  const [tools, setTools] = useState<Tool[]>([])
  const [plugins, setPlugins] = useState<PluginConfigTool[]>([])
  const [apiError, setApiError] = useState<string>('')
  const [hotkey, setHotkey] = useState<string>('Option+Shift+Space')
  const [favoriteTools, setFavoriteTools] = useState<string[]>([])
  const [recentTools, setRecentTools] = useState<string[]>([])

  const [sidebarEditHost, setSidebarEditHost] = useState<HTMLElement | null>(null)

  const [prefs, setPrefs] = useState<PanelPrefs>(() => loadPrefs())
  const [editMode, setEditMode] = useState(false)
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const [wallPaths, setWallPaths] = useState<{ yaml: string; layout: string } | null>(null)
  const [wallWarnings, setWallWarnings] = useState<string[]>([])
  const [wallConflict, setWallConflict] = useState(false)
  const [registryNonce, setRegistryNonce] = useState(0)

  const wallVersionRef = useRef<string>('')
  const saveTimerRef = useRef<number | null>(null)

  // Apply theme & skin synchronously before first paint so there is zero flash.
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = prefs.theme
    document.documentElement.dataset.skin = prefs.skin
  }, [prefs.theme, prefs.skin])

  const loadWallFromServer = useCallback(async () => {
    try {
      const res: WallResult = await api.dashboardWall()
      wallVersionRef.current = res.version
      setWallPaths(res.paths)
      setWallWarnings(res.warnings ?? [])
      setWallConflict(false)
      const next = sanitizePrefs(res.config)
      setPrefs(next)
      savePrefs(next)
      clearPrefsPending()
    } catch {
      /* keep localStorage cache */
    }
  }, [])

  const loadRegistry = useCallback(async (includePlugins: boolean) => {
    try {
      const [toolsRes, plugsRes, setRes] = await Promise.all([
        api.tools(),
        includePlugins ? pluginConfigs.list() : Promise.resolve(null),
        settingsApi.get().catch(() => null),
      ])
      setTools(toolsRes.tools ?? [])
      if (plugsRes) setPlugins(plugsRes.plugins ?? [])
      setApiError('')
      if (setRes) {
        if (setRes.config.launcher.hotkey) setHotkey(setRes.config.launcher.hotkey)
        if (Array.isArray(setRes.config.launcher.favorite_tools)) {
          setFavoriteTools(setRes.config.launcher.favorite_tools)
        }
        if (Array.isArray(setRes.config.launcher.recent_tools)) {
          setRecentTools(setRes.config.launcher.recent_tools)
        }
      }
      setRegistryNonce((n) => n + 1)
    } catch (err) {
      setApiError(err instanceof ApiError ? err.message : String(err))
    }
  }, [])

  const isLauncherOnly = viewMode === 'launcher'
  useEffect(() => {
    if (!isLauncherOnly) {
      void loadWallFromServer()
    }
    void loadRegistry(!isLauncherOnly)
  }, [loadWallFromServer, loadRegistry, lang, isLauncherOnly])

  // Launcher window is reused between hotkey invocations: refresh tool metadata
  // (panel / quick_panel URLs from newly installed manifests) on every focus/wake.
  useEffect(() => {
    if (!isLauncherOnly) return
    const refreshTools = () => {
      void loadRegistry(false)
    }
    const onVisibility = () => {
      if (!document.hidden) refreshTools()
    }
    window.addEventListener('focus', refreshTools)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', refreshTools)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isLauncherOnly, loadRegistry])

  const persistPrefs = useCallback((next: PanelPrefs) => {
    setPrefs(next)
    savePrefs(next)
    markPrefsPending(wallVersionRef.current)

    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.dashboardWallSave({
          config: toWallSnapshot(next),
          base_version: wallVersionRef.current || undefined,
        })
        wallVersionRef.current = res.version
        setWallWarnings(res.warnings ?? [])
        setWallConflict(false)
        clearPrefsPending()
      } catch (err) {
        if (err instanceof ApiError && err.status === 412) {
          setWallConflict(true)
        }
      }
    }, 220)
  }, [])

  const updatePrefs = useCallback(
    (updater: (prev: PanelPrefs) => PanelPrefs) => {
      setPrefs((prev) => {
        const next = updater(prev)
        persistPrefs(next)
        return next
      })
    },
    [persistPrefs],
  )

  // Listen to Settings theme/skin change events so Settings and Wall stay synchronized.
  useEffect(() => {
    const onThemeEvt = (e: Event) => {
      const next = (e as CustomEvent<ThemeMode>).detail
      if (next === 'dark' || next === 'light') {
        updatePrefs((p) => ({ ...p, theme: next }))
      }
    }
    const onSkinEvt = (e: Event) => {
      const next = (e as CustomEvent<ThemeSkin>).detail
      if (next) {
        updatePrefs((p) => ({ ...p, skin: next }))
      }
    }
    window.addEventListener(PANEL_THEME_EVENT, onThemeEvt)
    window.addEventListener(PANEL_SKIN_EVENT, onSkinEvt)
    return () => {
      window.removeEventListener(PANEL_THEME_EVENT, onThemeEvt)
      window.removeEventListener(PANEL_SKIN_EVENT, onSkinEvt)
    }
  }, [updatePrefs])

  // Keep isolated plugin iframe panels in sync with the workbench's light/dark theme.
  const postPanelTheme = useCallback(() => {
    const msg = buildThemeMessage(prefs.theme, prefs.skin)
    const frame = panelIframeRef.current
    if (!frame?.contentWindow) return
    let origin = '*'
    try {
      if (frame.src) origin = new URL(frame.src, window.location.origin).origin
    } catch {
      /* fallback to '*' */
    }
    frame.contentWindow.postMessage(msg, origin)
  }, [prefs.theme, prefs.skin])

  useEffect(() => {
    setPanelFrameLayout(null)
    postPanelTheme()
  }, [postPanelTheme, activeToolId, viewMode])

  // Panels can request a fresh theme on boot, report layout for outer scroll, or publish sub-navigation.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = panelIframeRef.current
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      const data = event.data as { type?: string; mode?: string; height?: number; bg?: string } | null
      if (!data) return
      if (data.type === 'ihub:theme-ready') {
        postPanelTheme()
        try {
          frame.contentWindow?.postMessage({ type: 'ihb:measure' }, new URL(frame.src, window.location.origin).origin)
        } catch {
          /* ignore */
        }
      } else if (data.type === 'ihb:panel-layout') {
        if (data.mode === 'app') {
          setPanelFrameLayout({ mode: 'app' })
        } else if (data.mode === 'flow' && typeof data.height === 'number' && Number.isFinite(data.height) && data.height >= 160 && data.height <= 200000) {
          const h = Math.ceil(data.height)
          const bg = typeof data.bg === 'string' ? data.bg : undefined
          setPanelFrameLayout((prev) => (prev && prev.mode === 'flow' && prev.height === h && prev.bg === bg ? prev : { mode: 'flow', height: h, bg }))
        }
      } else if (data.type === 'ihub:popout') {
        try {
          const expectedOrigin = new URL(frame.src, window.location.origin).origin
          if (event.origin !== expectedOrigin) return
          const pop = parsePopoutRequest(data)
          if (!pop) return
          const target = resolvePluginPopoutUrl(frame.src, pop.path, window.location.origin)
          if (!target) return
          void api
            .popoutWindow(target, pop.title || '', {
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
        } catch {
          /* ignore invalid popout message */
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [postPanelTheme, activeToolId])

  const openWebLauncher = useCallback(() => {
    setLauncherNonce((n) => n + 1)
    setWebLauncherOpen(true)
  }, [])
  const closeWebLauncher = useCallback(() => {
    setWebLauncherOpen(false)
  }, [])

  // Global keyboard shortcut: Cmd/Ctrl+, opens settings, Cmd/Ctrl+K toggles the web launcher modal.
  useEffect(() => {
    const nativeLauncherWindow = new URLSearchParams(window.location.search).get('view') === 'launcher'
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape' && webLauncherOpen) {
        e.preventDefault()
        closeWebLauncher()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault()
        closeWebLauncher()
        setViewMode((m) => (m === 'settings' ? 'workbench' : 'settings'))
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !nativeLauncherWindow) {
        e.preventDefault()
        if (webLauncherOpen) closeWebLauncher()
        else openWebLauncher()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [webLauncherOpen, closeWebLauncher, openWebLauncher])

  const handleSelectTool = useCallback(
    (toolId: string) => {
      if (toolId === 'settings') {
        setSettingsTab('general')
        setViewMode('settings')
        return
      }
      if (toolId === 'capsules') {
        setSettingsTab('capsules')
        setViewMode('settings')
        return
      }
      setActiveToolId(toolId)
      setViewMode('workbench')
      if (toolId !== 'dashboard') {
        const nextRecent = [toolId, ...recentTools.filter((id) => id !== toolId)].slice(0, 8)
        setRecentTools(nextRecent)
        void settingsApi.set('recent_tools', nextRecent).catch(() => {})
      }
    },
    [recentTools],
  )

  // Keep the browser URL in sync with the active view (?tool=<id>, /?view=settings...).
  // popstate restores state and the URL already matches afterwards, so Back never re-pushes.
  const firstUrlSyncRef = useRef(true)
  useEffect(() => {
    const next = urlForState(viewMode, activeToolId, settingsTab)
    if (!next) return
    const current = `${window.location.pathname}${window.location.search}`
    if (current !== next) {
      if (firstUrlSyncRef.current) window.history.replaceState(window.history.state, '', next)
      else window.history.pushState(null, '', next)
    }
    firstUrlSyncRef.current = false
  }, [viewMode, activeToolId, settingsTab])

  useEffect(() => {
    const onPop = () => {
      const s = stateFromUrl()
      setViewMode(s.viewMode)
      setActiveToolId(s.toolId)
      setSettingsTab(s.settingsTab)
      setWebLauncherOpen(false)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const handleToggleFavorite = useCallback(
    (toolId: string) => {
      const next = favoriteTools.includes(toolId)
        ? favoriteTools.filter((id) => id !== toolId)
        : [...favoriteTools, toolId]
      setFavoriteTools(next)
      void settingsApi.set('favorite_tools', next).catch(() => {})
    },
    [favoriteTools],
  )

  const customize: WallCustomize = {
    prefs,
    editMode,
    setEditMode,
    open: customizeOpen,
    setOpen: setCustomizeOpen,
    onTheme: (theme) => updatePrefs((p) => ({ ...p, theme })),
    onSkin: (skin) => updatePrefs((p) => ({ ...p, skin })),
    onSize: (id, size: CardSize | null) =>
      updatePrefs((p) => {
        const sizes = { ...p.sizes }
        if (size === null) delete sizes[id]
        else sizes[id] = size
        return { ...p, sizes }
      }),
    onToggleHidden: (id) =>
      updatePrefs((p) => {
        const hidden = p.hidden.includes(id)
          ? p.hidden.filter((x) => x !== id)
          : [...p.hidden, id]
        return { ...p, hidden }
      }),
    onReset: () => persistPrefs({ ...DEFAULT_PREFS, theme: prefs.theme, skin: prefs.skin }),
    onLayout: (layout: Record<string, WallLayoutEntry>) =>
      updatePrefs((p) => ({ ...p, layout })),
    onOrder: (order) => updatePrefs((p) => ({ ...p, order })),
    onFolders: (folders: WallFolder[]) => updatePrefs((p) => ({ ...p, folders })),
    onRegions: (regions: WallRegion[]) => updatePrefs((p) => ({ ...p, regions })),
    onMoveRegionPage: (id, page) =>
      updatePrefs((p) => {
        const regions = moveRegionToPage(p.regions, id, page)
        const layout = { ...p.layout }
        for (const [cardId, groupId] of Object.entries(p.groups)) {
          if (groupId === id && layout[cardId]) {
            layout[cardId] = { ...layout[cardId], page }
          }
        }
        return { ...p, regions, layout }
      }),
    onGroups: (groups) => updatePrefs((p) => ({ ...p, groups })),
    onPacking: (packing: PackingMode) => updatePrefs((p) => ({ ...p, packing })),
    wallPaths,
    wallWarnings,
    wallConflict,
    onReloadWall: () => void loadWallFromServer(),
    onPages: (pages) => updatePrefs((p) => ({ ...p, pages })),
    onDeletePage: (index) =>
      updatePrefs((p) => {
        const pages = p.pages.filter((_, i) => i !== index)
        return { ...p, pages }
      }),
    onMovePage: (from, to) =>
      updatePrefs((p) => {
        const pages = [...p.pages]
        const [moved] = pages.splice(from, 1)
        if (moved !== undefined) pages.splice(to, 0, moved)
        return { ...p, pages }
      }),
    onPageMode: (pageMode) => updatePrefs((p) => ({ ...p, pageMode })),
    onPageNav: (pageNav) => updatePrefs((p) => ({ ...p, pageNav })),
    onPageNavAlign: (pageNavAlign) => updatePrefs((p) => ({ ...p, pageNavAlign })),
    onPageLabel: (pageLabel) => updatePrefs((p) => ({ ...p, pageLabel })),
    onPageRows: (pageRows) => updatePrefs((p) => ({ ...p, pageRows })),
  }

  const builtinTools: BuiltinToolItem[] = tools
    .filter((tool) => tool.id !== 'dashboard')
    .map((tool) => ({
      id: tool.id,
      name: tool.name,
      icon: tool.icon,
      app_icon: tool.app_icon,
      description: tool.description,
      keywords: tool.keywords ?? tool.id,
      ready: tool.ready,
      status: tool.status,
      panel: tool.panel,
      quick_panel: tool.quick_panel,
      command: tool.command,
    }))

  const activeTool = tools.find((item) => item.id === activeToolId)

  const isWallTool = viewMode === 'workbench' && activeToolId === 'dashboard'

  // Browser tab title follows current tool so multiple open tabs are distinguishable.
  useEffect(() => {
    const base = appName || 'ihub'
    if (isWallTool) {
      document.title = base
    } else if (viewMode === 'settings') {
      document.title = `${lang === 'zh-CN' ? '设置' : 'Settings'} · ${base}`
    } else if (activeTool?.name) {
      document.title = `${activeTool.name} · ${base}`
    } else {
      document.title = base
    }
  }, [isWallTool, viewMode, activeTool, lang, appName])

  const openActiveToolStandalone = useCallback(() => {
    const panel = activeTool?.panel
    if (!panel) return
    const resolved = apiUrl(panel)
    const href = resolved.startsWith('http') ? resolved : `${window.location.origin}${resolved}`
    void api.openExternalUrl(href).catch(() => {})
  }, [activeTool])
  const isDashboardEditing = isWallTool && editMode

  // Close the top-bar tool switcher menu on outside click or Escape.
  useEffect(() => {
    if (!toolMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (!toolMenuRef.current?.contains(e.target as Node)) setToolMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setToolMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [toolMenuOpen])


  const webLauncherOverlay = webLauncherOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4 bg-black/40 backdrop-blur-[2px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !webLauncherPinned) closeWebLauncher()
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('app.launcher')}
            className="w-full max-w-[680px] h-[540px] max-h-[76vh] rounded-xl border shadow-2xl overflow-hidden flex flex-col"
            style={{
              background: 'var(--ink-0)',
              borderColor: webLauncherPinned ? 'var(--ink-accent)' : 'var(--ink-line-strong, var(--ink-line))',
            }}
          >
            <Launcher
              builtinTools={builtinTools}
              onSelectTool={(id) => {
                closeWebLauncher()
                handleSelectTool(id)
              }}
              onClose={closeWebLauncher}
              isPinned={webLauncherPinned}
              onTogglePin={() => setWebLauncherPinned((p) => !p)}
              resetNonce={launcherNonce}
              apiError={apiError}
              hotkey={hotkey}
              onEditHotkey={() => {
                closeWebLauncher()
                setViewMode('settings')
              }}
              onOpenSettings={() => {
                closeWebLauncher()
                setViewMode('settings')
              }}
              theme={prefs.theme}
              onToggleTheme={() => updatePrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))}
              favoriteTools={favoriteTools}
              recentTools={recentTools}
              onToggleFavorite={handleToggleFavorite}
            />
          </div>
        </div>
  ) : null

  if (viewMode === 'launcher') {
    const isNativeLauncher = new URLSearchParams(window.location.search).get('view') === 'launcher'
    const closeLauncherWindow = () => {
      setLauncherSubTool(null)
      if (isNativeLauncher) {
        void desktopBridge.hideWindow()
      } else {
        setViewMode('workbench')
      }
    }
    return (
      <div className="h-screen w-screen overflow-hidden" style={{ background: 'var(--ink-0)' }}>
        {launcherSubTool === 'clipboard' ? (
          <Suspense fallback={null}>
            <ClipboardPanel
              compact
              onBack={() => setLauncherSubTool(null)}
              onPasted={() => {
                setLauncherSubTool(null)
                if (isNativeLauncher) {
                  void desktopBridge.hideWindow()
                } else {
                  setViewMode('workbench')
                }
              }}
            />
          </Suspense>
        ) : (
          <Launcher
            builtinTools={builtinTools}
            isPinned={nativeLauncherPinned}
            onTogglePin={() => {
              const next = !nativeLauncherPinned
              setNativeLauncherPinned(next)
              void desktopBridge.setPinned(next)
            }}
            onSelectTool={async (id) => {
              if (id === 'clipboard') {
                setLauncherSubTool('clipboard')
                return
              }
              if (isNativeLauncher) {
                if (id === 'dashboard' || id === '') {
                  await desktopBridge.openWallWindow()
                } else {
                  await desktopBridge.openExternal({ tool: id })
                }
                void desktopBridge.hideWindow()
              } else {
                handleSelectTool(id)
              }
            }}
            onClose={closeLauncherWindow}
            apiError={apiError}
            hotkey={hotkey}
            onEditHotkey={() => {
              if (isNativeLauncher) {
                void desktopBridge.openExternal({ tool: 'settings' })
                void desktopBridge.hideWindow()
              } else {
                setViewMode('settings')
              }
            }}
            onOpenSettings={() => {
              if (isNativeLauncher) {
                void desktopBridge.openExternal({ tool: 'settings' })
                void desktopBridge.hideWindow()
              } else {
                setViewMode('settings')
              }
            }}
            theme={prefs.theme}
            onToggleTheme={() =>
              updatePrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))
            }
            favoriteTools={favoriteTools}
            recentTools={recentTools}
            onToggleFavorite={handleToggleFavorite}
          />
        )}
        <DialogHost />
      </div>
    )
  }

  if (viewMode === 'settings') {
    return (
      <div className="h-screen w-screen overflow-hidden" style={{ background: 'var(--ink-1)', color: 'var(--ink-text)' }}>
        <Suspense fallback={<div className="p-8 text-sm" style={{ color: 'var(--ink-text-3)' }}>…</div>}>
          <Settings
            onBack={() => setViewMode('workbench')}
            initialTab={settingsTab}
            onTabChange={setSettingsTab}
          />
        </Suspense>
        {webLauncherOverlay}
        <DialogHost />
      </div>
    )
  }

  const isIframePanelView = viewMode === 'workbench' && activeToolId !== 'clipboard' && Boolean(activeTool?.panel)
  const panelSwitchLabel = isWallTool ? t('app.desktop') : activeTool?.name ?? appName
  const menuToolsFiltered = tools
    .filter((tool) => tool.id !== 'dashboard')
    .map((tool) => ({ tool, score: matchScore(`${tool.name} ${tool.id}`, toolMenuQuery) }))
    .filter((entry) => entry.score > 0 || !toolMenuQuery.trim())
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.tool)
  const panelFlowMode = isIframePanelView && panelFrameLayout?.mode !== 'app'
  const panelFlowHeight = panelFlowMode ? Math.max(Math.round(window.innerHeight) - 38, panelFrameLayout?.height ?? 0) : undefined

  return (
    <div
      className="ui-shell"
      data-workbench
      style={{ background: 'var(--ink-0)', color: 'var(--ink-text)', height: '100vh', display: 'flex', flexDirection: 'column' }}
    >
      <div className="ui-tooltopbar">
        <button
          type="button"
          className="ui-tooltopbar__brand"
          onClick={() => handleSelectTool('dashboard')}
          title={lang === 'zh-CN' ? '回到信息桌面' : 'Back to info desktop'}
          aria-label={lang === 'zh-CN' ? '回到信息桌面' : 'Back to info desktop'}
        >
          <BrandMark className="ui-tooltopbar__mark" />
          <span className="ui-tooltopbar__brandname">{appName}</span>
        </button>
        <div className="ui-tooltopbar__actions flex items-center gap-1">
          <button
            type="button"
            className="ui-tooltopbar__launcher"
            onClick={openWebLauncher}
            title={`${t('app.launcherTooltip')} (${formatHotkey(hotkey)})`}
          >
            <Icon name="search" size={13} />
            <span>{lang === 'zh-CN' ? '启动器' : 'Launcher'}</span>
            <kbd className="ui-tooltopbar__kbd">⌘K</kbd>
          </button>
          {activeTool?.panel && (
            <button
              type="button"
              onClick={openActiveToolStandalone}
              className="ui-btn ui-btn--ghost ui-btn--icon h-7 w-7"
              title={t('app.openStandalone')}
              aria-label={t('app.openStandalone')}
            >
              <Icon name="arrowUpRight" size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={() => updatePrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))}
            className="ui-btn ui-btn--ghost ui-btn--icon h-7 w-7"
            title={prefs.theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
            aria-label={t('app.toggleTheme')}
          >
            <Icon name={prefs.theme === 'dark' ? 'sun' : 'moon'} size={14} />
          </button>
          <button
            type="button"
            onClick={() => {
              const next = lang === 'zh-CN' ? 'en' : 'zh-CN'
              setLang(next)
              void settingsApi.set('ui_language', next)
            }}
            className="ui-btn ui-btn--ghost text-[11px] px-1.5 h-7 shrink-0"
            title={lang === 'zh-CN' ? 'Switch to English' : '切换到简体中文'}
          >
            {lang === 'zh-CN' ? 'EN' : '中文'}
          </button>
          <div className="ui-tooltopbar__switchwrap" ref={toolMenuRef}>
            <button
              type="button"
              className="ui-tooltopbar__switch"
              onClick={() => {
                setToolMenuOpen((o) => !o)
                setToolMenuQuery('')
              }}
              aria-expanded={toolMenuOpen}
              aria-haspopup="menu"
              title={`${lang === 'zh-CN' ? '应用列表 · 切换工具' : 'App list · Switch tool'}（${panelSwitchLabel}）`}
              aria-label={lang === 'zh-CN' ? '应用列表' : 'App list'}
            >
              <Icon name="grid" size={17} />
            </button>
            {toolMenuOpen && (
              <div className="ui-toolmenu" role="menu" aria-label={lang === 'zh-CN' ? '切换工具' : 'Switch tool'}>
                <div className="ui-toolmenu__search">
                  <Icon name="search" size={13} className="text-[var(--ink-text-3)] shrink-0" />
                  <input
                    type="text"
                    value={toolMenuQuery}
                    onChange={(e) => setToolMenuQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        const first = e.currentTarget.closest('.ui-toolmenu')?.querySelector<HTMLButtonElement>('.ui-toolmenu__item')
                        first?.click()
                      }
                    }}
                    placeholder={lang === 'zh-CN' ? '搜索工具（名称 / 拼音）…' : 'Filter tools (name / pinyin)…'}
                    autoFocus
                  />
                </div>
                <div className="ui-toolmenu__list">
                  {(!toolMenuQuery.trim() || matchScore(`${t('app.desktop')} dashboard`, toolMenuQuery) > 0) && (
                    <button
                      type="button"
                      role="menuitem"
                      className={`ui-toolmenu__item${isWallTool ? ' is-active' : ''}`}
                      onClick={() => {
                        handleSelectTool('dashboard')
                        setToolMenuOpen(false)
                        setToolMenuQuery('')
                      }}
                    >
                      <ToolIcon icon="/desktop.svg" fallback="dashboard" size={15} />
                      <span>{t('app.desktop')}</span>
                    </button>
                  )}
                  {menuToolsFiltered.map((tool) => {
                    const active = viewMode === 'workbench' && activeToolId === tool.id
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        role="menuitem"
                        className={`ui-toolmenu__item${active ? ' is-active' : ''}`}
                        onClick={() => {
                          handleSelectTool(tool.id)
                          setToolMenuOpen(false)
                          setToolMenuQuery('')
                        }}
                      >
                        <ToolIcon icon={tool.app_icon || tool.icon} fallback="plugin" size={15} />
                        <span className="truncate">{tool.name}</span>
                      </button>
                    )
                  })}
                  {menuToolsFiltered.length === 0 && (
                    <div className="px-2 py-3 text-center text-xs text-[var(--ink-text-3)]">
                      {lang === 'zh-CN' ? '没有匹配的工具' : 'No matching tools'}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          {isWallTool && (
            <button
              type="button"
              data-edit-trigger
              onClick={() => {
                setCustomizeOpen(false)
                setEditMode(true)
              }}
              className="ui-btn ui-btn--ghost ui-btn--icon h-7 w-7"
              title={t('dashboard.editTooltip')}
              aria-label={t('dashboard.edit')}
            >
              <Icon name="edit" size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setViewMode('settings')}
            className="ui-btn ui-btn--ghost ui-btn--icon h-7 w-7"
            title={t('app.settingsTooltip')}
            aria-label={t('app.settings')}
          >
            <Icon name="settings" size={14} />
          </button>
        </div>
      </div>

      <div className="ui-shell-body" style={{ display: 'flex', flex: '1 1 auto', minHeight: 0 }}>
        {/* Left sidebar is retired in favor of the top switcher bar; shown only as wall edit drawer host. */}
        {isDashboardEditing && (
          <aside className="ui-sidebar" data-edit-sidebar="1" aria-label={t('app.navMain')}>
              <div ref={setSidebarEditHost} className="flex-1 min-h-0 flex flex-col overflow-hidden" />
          </aside>
        )}

        {/* Main workbench area: slim top switcher bar + active view (no left host sidebar). */}
        <main className="ui-main" data-wall-tool={isWallTool ? '' : undefined} data-wall-editing={isDashboardEditing ? '' : undefined}>

          {isWallTool ? (
            <section className="tool-page" data-tool-page="dashboard">
              <Suspense fallback={<div className="p-8 text-sm" style={{ color: 'var(--ink-text-3)' }}>…</div>}>
                <Dashboard
                  customize={customize}
                  tools={tools}
                  plugins={plugins}
                  registryNonce={registryNonce}
                  onOpenTool={handleSelectTool}
                  sidebarEditHost={sidebarEditHost}
                />
              </Suspense>
            </section>
          ) : (
            <div
              className={
                !isIframePanelView
                  ? 'ui-plugin-stage'
                  : panelFlowMode ? 'ui-plugin-stage ui-plugin-stage--flow' : 'ui-plugin-stage ui-plugin-stage--app'
              }
              style={isIframePanelView && panelFrameLayout?.bg ? { background: panelFrameLayout.bg } : undefined}
            >
              <Suspense fallback={<div className="p-8 text-sm" style={{ color: 'var(--ink-text-3)' }}>…</div>}>
                {activeToolId === 'clipboard' ? (
                  <div className="ui-plugin-canvas">
                    <ClipboardPanel />
                  </div>
                ) : activeTool?.panel ? (
                  <div className={panelFlowMode ? 'ui-plugin-canvas ui-plugin-canvas--flow' : 'ui-plugin-canvas ui-plugin-canvas--app'}>
                    <iframe
                      key={activeTool.id}
                      ref={panelIframeRef}
                      src={activeTool.panel ?? ''}
                      title={activeTool.name}
                      onLoad={(e) => {
                        postPanelTheme()
                        try {
                          const frameSrc = e.currentTarget.src
                          const origin = new URL(frameSrc, window.location.origin).origin
                          panelIframeRef.current?.contentWindow?.postMessage({ type: 'ihub:measure' }, origin)
                        } catch {
                          /* ignore */
                        }
                      }}
                      className="tool-panel-frame"
                      scrolling={panelFlowMode ? 'no' : undefined}
                      style={panelFlowHeight ? { height: `${panelFlowHeight}px`, flex: 'none' } : undefined}
                    />
                  </div>
                ) : (
                  <div className="p-8 text-sm" style={{ color: 'var(--ink-text-2)' }}>
                    {activeTool ? `${activeTool.name}: ${activeTool.description}` : ''}
                  </div>
                )}
              </Suspense>
            </div>
          )}
        </main>
      </div>
      {webLauncherOverlay}

      {/* Mobile touch bottom dock (shown only on <=640px narrow viewports) */}
      <nav className="ui-mobile-dock" aria-label={lang === 'zh-CN' ? '移动快捷栏' : 'Mobile quick bar'}>
        <button
          type="button"
          className="ui-mobile-dock__search"
          onClick={() => {
            setLauncherNonce((n) => n + 1)
            setWebLauncherOpen(true)
          }}
        >
          <Icon name="search" size={16} />
          <span className="truncate">
            {lang === 'zh-CN' ? '搜索工具、胶囊或输入指令…' : 'Search tools, capsules, or commands…'}
          </span>
        </button>
        <button
          type="button"
          className={`ui-mobile-dock__btn${isWallTool ? ' is-active' : ''}`}
          aria-label={t('app.desktop')}
          onClick={() => handleSelectTool('dashboard')}
        >
          <Icon name="home" size={18} />
        </button>
        <button
          type="button"
          className="ui-mobile-dock__btn"
          aria-label={lang === 'zh-CN' ? '应用列表' : 'App list'}
          onClick={() => {
            setToolMenuOpen((o) => !o)
            setToolMenuQuery('')
          }}
        >
          <Icon name="grid" size={18} />
        </button>
        <button
          type="button"
          className="ui-mobile-dock__btn"
          aria-label={t('app.settings')}
          onClick={() => setViewMode('settings')}
        >
          <Icon name="settings" size={18} />
        </button>
      </nav>

      {/* Remote device pairing modal (?pair=1 from `ihub auth pair`) */}
      {pairOpen && (
        <div
          className="ui-pair-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lang === 'zh-CN' ? '远程设备配对' : 'Pair remote device'}
        >
          <form
            className="ui-pair-card"
            onSubmit={async (e) => {
              e.preventDefault()
              const tok = pairTokenInput.trim()
              if (tok.length < 16) {
                setPairError(lang === 'zh-CN' ? '请粘贴完整的管理令牌（运行 ihub auth pair 查看）' : 'Paste the full management token from `ihub auth pair`.')
                return
              }
              setPairBusy(true)
              setPairError('')
              try {
                setManagementToken(tok, true)
                await api.launcherUsage()
                setPairOpen(false)
                setPairTokenInput('')
                const nextUrl = new URL(window.location.href)
                nextUrl.searchParams.delete('pair')
                window.history.replaceState({}, '', nextUrl.pathname + nextUrl.search)
              } catch {
                setManagementToken(null, true)
                setPairError(lang === 'zh-CN' ? '验证失败，请确认令牌无误且与 ihub 连通。' : 'Verification failed. Check the token and connection.')
              } finally {
                setPairBusy(false)
              }
            }}
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <h2 className="text-sm font-semibold text-[var(--ink-text)]">
                {lang === 'zh-CN' ? '配对此远程设备' : 'Pair this remote device'}
              </h2>
              <button
                type="button"
                className="ui-btn ui-btn--ghost ui-btn--icon"
                aria-label={t('launcher.exit')}
                onClick={() => setPairOpen(false)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            <p className="ui-meta mb-3">
              {lang === 'zh-CN'
                ? '在宿主机运行 ihub auth pair 获取管理令牌，粘贴到下方即可完成一次性配对。'
                : 'Run `ihub auth pair` on your host and paste the management token below to pair this browser.'}
            </p>
            <input
              type="password"
              value={pairTokenInput}
              onChange={(e) => setPairTokenInput(e.target.value)}
              placeholder={lang === 'zh-CN' ? '粘贴管理令牌…' : 'Paste management token…'}
              autoComplete="off"
              autoFocus
              className="ui-pair-input"
            />
            {pairError && <div className="text-xs text-[var(--ink-warn-text)] mt-2">{pairError}</div>}
            <div className="flex justify-end gap-2 mt-3">
              <button type="button" className="ui-btn ui-btn--ghost" onClick={() => setPairOpen(false)}>
                {lang === 'zh-CN' ? '稍后' : 'Later'}
              </button>
              <button type="submit" disabled={pairBusy} className="ui-btn ui-btn--primary">
                {pairBusy ? '…' : lang === 'zh-CN' ? '完成配对' : 'Pair'}
              </button>
            </div>
          </form>
        </div>
      )}

      <DialogHost />
    </div>
  )
}