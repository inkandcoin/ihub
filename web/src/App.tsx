import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  api,
  ApiError,
  pluginConfigs,
  settings as settingsApi,
  type PluginConfigTool,
  type Tool,
  type WallLayoutEntry,
  type WallResult,
} from './api'
import { useAppName } from './appName'
import { useStartupSidebarCollapsed } from './sidebarStartup'
import { formatHotkey, desktopBridge } from './desktopBridge'
import Launcher, { type BuiltinToolItem } from './components/Launcher'
import DialogHost from './components/DialogHost'
import type { WallCustomize } from './components/Dashboard'
import { BrandMark } from './components/icons/BrandMark'
import { Icon } from './components/icons/Icon'
import { ToolIcon } from './components/icons/ToolIcon'

const CardsPanel = lazy(() => import('./components/CardsPanel'))
const ClipboardPanel = lazy(() => import('./components/ClipboardPanel'))
const Rss = lazy(() => import('./components/Rss'))
const Vitals = lazy(() => import('./components/Vitals'))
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
  const [launcherSubTool, setLauncherSubTool] = useState<string | null>(null)
  const [nativeLauncherPinned, setNativeLauncherPinned] = useState(false)
  const [webLauncherOpen, setWebLauncherOpen] = useState(false)
  const [webLauncherPinned, setWebLauncherPinned] = useState(false)
  const [launcherNonce, setLauncherNonce] = useState(0)
  const [tools, setTools] = useState<Tool[]>([])
  const [plugins, setPlugins] = useState<PluginConfigTool[]>([])
  const [apiError, setApiError] = useState<string>('')
  const [hotkey, setHotkey] = useState<string>('Option+Shift+Space')
  const [favoriteTools, setFavoriteTools] = useState<string[]>([])
  const [recentTools, setRecentTools] = useState<string[]>([])

  const isWidgetWindow = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('widget') === '1'
  const [sidebarCollapsed, setSidebarCollapsed, markSidebarToggled] = useStartupSidebarCollapsed(isWidgetWindow)
  const toggleSidebar = useCallback(() => {
    markSidebarToggled()
    setSidebarCollapsed((prev) => !prev)
  }, [markSidebarToggled, setSidebarCollapsed])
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
    panelIframeRef.current?.contentWindow?.postMessage(
      { type: 'ihub:theme', theme: prefs.theme },
      '*',
    )
  }, [prefs.theme])

  useEffect(() => {
    postPanelTheme()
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
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault()
        toggleSidebar()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !nativeLauncherWindow) {
        e.preventDefault()
        if (webLauncherOpen) closeWebLauncher()
        else openWebLauncher()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleSidebar, webLauncherOpen, closeWebLauncher, openWebLauncher])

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
  const isDashboardEditing = isWallTool && editMode
  // Completely hide the sidebar (no icon rail); editing the wall always opens it into the edit drawer.
  const effectiveSidebarCollapsed = sidebarCollapsed && !isDashboardEditing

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

  return (
    <div
      className={`ui-shell${effectiveSidebarCollapsed ? ' ui-shell--collapsed-sidebar' : ''}`}
      data-workbench
      style={{ background: 'var(--ink-0)', color: 'var(--ink-text)', height: '100vh' }}
    >
      {/* Unified sidebar: navigation normally, or Component Library + Customize drawer when editing the wall. */}
      {!effectiveSidebarCollapsed && (
        <aside
          className="ui-sidebar"
          data-edit-sidebar={isDashboardEditing ? '1' : undefined}
          aria-label={t('app.navMain')}
        >
          <div className="ui-sidebar__brand flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <BrandMark className="ui-sidebar__mark shrink-0" />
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

          {/* Edit-mode drawer portal host: occupies the full sidebar body, never at the bottom of nav. */}
          <div
            ref={setSidebarEditHost}
            className={isDashboardEditing ? 'flex-1 min-h-0 flex flex-col overflow-hidden' : 'hidden'}
          />

          {!isDashboardEditing && (
            <>
              <div className="ui-sidebar__body">
                <div className="space-y-0.5 pb-2">
                  <button
                    type="button"
                    onClick={openWebLauncher}
                    className="ui-nav__item"
                    title={t('app.launcherTooltip')}
                  >
                    <Icon name="search" className="ui-nav__icon" size={16} />
                    <span className="ui-nav__label">{t('app.launcher')}</span>
                    <kbd className="ui-kbd ui-nav__kbd">⌘K</kbd>
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('settings')}
                    aria-current={viewMode === 'settings' ? 'page' : undefined}
                    className="ui-nav__item"
                    title={t('app.settingsTooltip')}
                  >
                    <Icon name="settings" className="ui-nav__icon" size={16} />
                    <span className="ui-nav__label">{t('app.settings')}</span>
                    <kbd className="ui-kbd ui-nav__kbd">⌘,</kbd>
                  </button>
                </div>

                <div className="border-t border-[var(--ink-line)] pt-2 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => handleSelectTool('dashboard')}
                    aria-current={isWallTool ? 'page' : undefined}
                    className="ui-nav__item"
                    title={t('app.desktopTooltip')}
                  >
                    <ToolIcon icon="dashboard" fallback="home" size={16} />
                    <span className="ui-nav__label">{t('app.desktop')}</span>
                  </button>
                </div>

                <nav className="pt-1" aria-label={t('app.tools')}>
                  <div className="ui-nav__group">{t('app.tools')}</div>
                  <div className="space-y-0.5">
                    {tools
                      .filter((tool) => tool.id !== 'dashboard')
                      .map((tool) => {
                        const active = viewMode === 'workbench' && activeToolId === tool.id
                        return (
                          <button
                            key={tool.id}
                            type="button"
                            onClick={() => handleSelectTool(tool.id)}
                            aria-current={active ? 'page' : undefined}
                            title={`${tool.name} · ${tool.status}`}
                            className="ui-nav__item"
                          >
                            <ToolIcon icon={tool.icon} fallback="plugin" size={16} />
                            <span className="ui-nav__label">{tool.name}</span>
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-1.5 rounded-full shrink-0"
                              style={{ background: active ? 'var(--ink-accent)' : 'var(--ink-4)' }}
                            />
                          </button>
                        )
                      })}
                  </div>
                </nav>
              </div>

              <div className="ui-sidebar__foot">
                <span className="ui-mono truncate" title={`${t('app.hotkeyTooltip') || ''}`}>
                  {formatHotkey(hotkey)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const next = lang === 'zh-CN' ? 'en' : 'zh-CN'
                    setLang(next)
                    void settingsApi.set('ui_language', next)
                  }}
                  className="ui-btn ui-btn--ghost text-[11px] px-1.5 py-0.5 shrink-0"
                  title={lang === 'zh-CN' ? 'Switch to English' : '切换到简体中文'}
                >
                  {lang === 'zh-CN' ? 'EN' : '中文'}
                </button>
              </div>
            </>
          )}
        </aside>
      )}

      {/* Main content area: legacy pagehead + scrollable page body. */}
      <main
        className="ui-main"
        data-wall-page={effectiveSidebarCollapsed && isWallTool ? '' : undefined}
        data-wall-tool={isWallTool ? '' : undefined}
      >
        <header className="ui-pagehead">
          {effectiveSidebarCollapsed && (
            <>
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
                <BrandMark />
                <span className="ui-pagehead__name">{appName}</span>
              </span>
            </>
          )}
          {isWallTool ? (
            <div className="ui-pagehead__wall" data-pagehead-meta />
          ) : (
            <h1 className="ui-pagehead__title">
              {viewMode === 'settings' ? (
                <>
                  <Icon name="settings" size={16} className="ui-pagehead__icon" />
                  <span>{lang === 'zh-CN' ? '设置' : 'Settings'}</span>
                </>
              ) : (
                <>
                  <ToolIcon icon={activeTool?.icon ?? 'plugin'} fallback="plugin" size={16} className="ui-pagehead__icon" />
                  <span>{activeTool?.name ?? activeToolId}</span>
                </>
              )}
            </h1>
          )}
          <div className="ui-pagehead__actions">
            {isWallTool && <div className="ui-pagehead__wall-actions" data-pagehead-actions />}
            <button
              type="button"
              onClick={() => updatePrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))}
              className="ui-btn ui-btn--ghost ui-btn--icon"
              title={prefs.theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
              aria-label={t('app.toggleTheme')}
            >
              <Icon name={prefs.theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>
            <button
              type="button"
              onClick={openWebLauncher}
              className="ui-btn ui-btn--ghost ui-btn--icon"
              title={`${t('app.search')} (${formatHotkey(hotkey)})`}
              aria-label={t('app.launcher')}
            >
              <Icon name="search" size={15} />
            </button>
          </div>
        </header>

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
          <div className={`flex-1 min-h-0 ${activeTool?.panel && activeToolId !== 'services' && activeToolId !== 'links' && activeToolId !== 'rss' && activeToolId !== 'vitals' ? 'overflow-hidden flex flex-col' : 'overflow-y-auto [scrollbar-gutter:stable] relative'}`}>
            <Suspense fallback={<div className="p-8 text-sm" style={{ color: 'var(--ink-text-3)' }}>…</div>}>
              {viewMode === 'settings' ? (
                <Settings onBack={() => setViewMode('workbench')} initialTab={settingsTab} />
              ) : activeToolId === 'clipboard' ? (
                <ClipboardPanel />
              ) : activeToolId === 'services' ? (
                <section className="workbench-panel">
                  <CardsPanel kind="services" />
                </section>
              ) : activeToolId === 'links' ? (
                <section className="workbench-panel">
                  <CardsPanel kind="links" />
                </section>
              ) : activeToolId === 'rss' ? (
                <section className="workbench-panel">
                  <Rss />
                </section>
              ) : activeToolId === 'vitals' ? (
                <section className="workbench-panel">
                  <Vitals />
                </section>
              ) : activeTool?.panel ? (
                <iframe
                  key={activeTool.id}
                  ref={panelIframeRef}
                  src={activeTool.panel}
                  title={activeTool.name}
                  onLoad={postPanelTheme}
                  className="tool-panel-frame"
                />
              ) : (
                <div className="p-8 text-sm" style={{ color: 'var(--ink-text-2)' }}>
                  {activeTool ? `${activeTool.name}: ${activeTool.description}` : ''}
                </div>
              )}
            </Suspense>
          </div>
        )}
      </main>

      {/* Web launcher: floating modal over the live workbench so the wall and plugin iframes stay mounted. */}
      {webLauncherOpen && (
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
      )}

      <DialogHost />
    </div>
  )
}