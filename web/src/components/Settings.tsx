import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  api,
  ApiError,
  pluginConfigs,
  setManagementToken,
  settings as settingsApi,
  type CatalogPlugin,
  type PluginConfigTool,
  type SettingsResponse,
} from '../api'
import { LANGUAGES, useI18n, type Lang } from '../i18n'
import { PANEL_SKIN_EVENT, PANEL_THEME_EVENT, SKINS, type ThemeMode, type ThemeSkin } from '../panelPrefs'
import { APP_NAME_EVENT, DEFAULT_APP_NAME, MAX_APP_NAME } from '../appName'
import { Icon, type IconName } from './icons/Icon'
import { ToolIcon } from './icons/ToolIcon'
import '../settings.css'

const CapsulesSection = lazy(() => import('./settings/CapsulesSection'))

interface SettingsProps {
  onBack?: () => void
  initialTab?: SettingsTab
  onTabChange?: (tab: SettingsTab) => void
}

type SettingsTab = 'general' | 'plugins' | 'capsules' | 'system'
type PluginsSubTab = 'installed' | 'catalog' | 'install'
type PluginFilter = 'all' | 'running' | 'inprocess' | 'disabled' | 'external'
type ToastTone = 'ok' | 'error'

interface HealthInfo {
  version: string
  mode: string
  locale: string
  plugins_total: number
  plugins_running: number
}

const SKIN_LABELS: Record<ThemeSkin, { en: string; zh: string }> = {
  ihub: { en: 'ihub', zh: 'ihub 默认' },
  moss: { en: 'Moss', zh: '苔绿' },
  cyber: { en: 'Cyber', zh: '赛博' },
  sublucis: { en: 'Sublucis', zh: '潜影' },
  vermilion: { en: 'Vermilion', zh: '朱砂' },
}

function ModalDialog({
  open,
  title,
  icon,
  small = false,
  onClose,
  children,
  footer,
}: {
  open: boolean
  title: string
  icon: IconName
  small?: boolean
  onClose: () => void
  children: ReactNode
  footer: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="st-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`st-modal${small ? ' st-modal--sm' : ''}`}
      >
        <div className="st-modal__head">
          <Icon name={icon} size={16} />
          <h3 className="st-modal__title">{title}</h3>
          <button
            type="button"
            className="st-icon-btn"
            onClick={onClose}
            aria-label="Close"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className="st-modal__body">{children}</div>
        <div className="st-modal__foot">{footer}</div>
      </div>
    </div>
  )
}

export default function Settings({ onBack, initialTab = 'general', onTabChange }: SettingsProps) {
  const { lang, setLang } = useI18n()
  const zh = lang === 'zh-CN'

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab)
  useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])
  const [pluginsSubTab, setPluginsSubTab] = useState<PluginsSubTab>('installed')
  const [pluginFilter, setPluginFilter] = useState<PluginFilter>('all')
  const [pluginQuery, setPluginQuery] = useState('')

  const [data, setData] = useState<SettingsResponse | null>(null)
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [plugins, setPlugins] = useState<PluginConfigTool[]>([])
  const [toolIcons, setToolIcons] = useState<Record<string, string>>({})
  const [pluginsLoading, setPluginsLoading] = useState(false)

  const [appNameInput, setAppNameInput] = useState('')
  const [savedAppName, setSavedAppName] = useState('')
  const [savingAppName, setSavingAppName] = useState(false)
  const [hotkey, setHotkey] = useState('Option+Shift+Space')
  const [savedHotkey, setSavedHotkey] = useState('Option+Shift+Space')
  const [idleSecs, setIdleSecs] = useState(180)
  const [savedIdleSecs, setSavedIdleSecs] = useState(180)
  const [savingLauncher, setSavingLauncher] = useState(false)

  const [toast, setToast] = useState<{ msg: string; tone: ToastTone } | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const [installSource, setInstallSource] = useState('')
  const [installSubdir, setInstallSubdir] = useState('')
  const [installForce, setInstallForce] = useState(false)
  const [installMode, setInstallMode] = useState<'auto' | 'release' | 'git'>('auto')
  const [catalog, setCatalog] = useState<CatalogPlugin[]>([])
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [confirmInstallOpen, setConfirmInstallOpen] = useState(false)
  const [installAck, setInstallAck] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<PluginConfigTool | null>(null)
  const [tokenModalOpen, setTokenModalOpen] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const retryAfterTokenRef = useRef<(() => Promise<void>) | null>(null)

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const notify = (msg: string, tone: ToastTone = 'ok') => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    setToast({ msg, tone })
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, 4200)
  }

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800)
    } catch {
      notify(zh ? '复制失败，请手动选中复制' : 'Copy failed — please copy manually', 'error')
    }
  }

  const loadCatalog = async () => {
    setCatalogLoading(true)
    try {
      const res = await pluginConfigs.catalog()
      setCatalog(res.plugins ?? [])
    } catch {
      /* catalog optional when offline */
    } finally {
      setCatalogLoading(false)
    }
  }

  const refreshPlugins = async () => {
    setPluginsLoading(true)
    try {
      const [p, t] = await Promise.all([pluginConfigs.list(), api.tools().catch(() => null)])
      setPlugins(p.plugins ?? [])
      if (t?.tools) {
        const map: Record<string, string> = {}
        for (const item of t.tools) {
          { const ic = item.app_icon || item.icon; if (ic) map[item.id] = ic }
        }
        setToolIcons(map)
      }
    } catch {
      /* ignore */
    } finally {
      setPluginsLoading(false)
    }
  }

  useEffect(() => {
    void (async () => {
      try {
        const [s, p, t, h] = await Promise.all([
          settingsApi.get(),
          pluginConfigs.list(),
          api.tools().catch(() => null),
          api.health().catch(() => null),
        ])
        setData(s)
        setPlugins(p.plugins ?? [])
        if (h) setHealth(h)
        if (t?.tools) {
          const map: Record<string, string> = {}
          for (const item of t.tools) {
            { const ic = item.app_icon || item.icon; if (ic) map[item.id] = ic }
          }
          setToolIcons(map)
        }
        const name = (s.config.app_name ?? '').trim()
        const hk = s.config.launcher.hotkey || 'Option+Shift+Space'
        const idle = s.config.launcher.idle_destroy_seconds || 180
        setAppNameInput(name)
        setSavedAppName(name)
        setHotkey(hk)
        setSavedHotkey(hk)
        setIdleSecs(idle)
        setSavedIdleSecs(idle)
        void loadCatalog()
      } catch {
        /* ignore */
      }
    })()
  }, [lang])

  const openCatalogInstall = (c: CatalogPlugin) => {
    setInstallSource(c.ref ? `${c.repo}@${c.ref}` : c.repo)
    setInstallSubdir(c.subdir ?? '')
    setInstallForce(c.installed)
    setInstallMode('auto')
    setInstallAck(false)
    setConfirmInstallOpen(true)
  }

  const runMgmt = async (fn: () => Promise<void>, retry?: () => Promise<void>) => {
    setActionBusy(true)
    try {
      await fn()
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.state === 'management_auth_required')) {
        retryAfterTokenRef.current = retry ?? fn
        setTokenInput('')
        setTokenModalOpen(true)
        return
      }
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setActionBusy(false)
    }
  }

  const submitManagementToken = async () => {
    const tok = tokenInput.trim()
    if (!tok) return
    setManagementToken(tok)
    setTokenModalOpen(false)
    const retry = retryAfterTokenRef.current
    retryAfterTokenRef.current = null
    if (retry) {
      await runMgmt(retry)
    } else {
      notify(zh ? '管理令牌已保存到当前会话' : 'Management token saved for this session')
    }
  }

  const sourceKindLabel = (src: string) => {
    const s = src.trim()
    if (installMode === 'release') {
      return zh ? '预编译 Release 包（下载当前平台二进制）' : 'Prebuilt Release bundle (platform binary)'
    }
    if (installMode === 'git') {
      return zh ? 'Git 源码仓库（克隆指定版本）' : 'Git source repository (clone)'
    }
    if (/^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(s) || /^[\w.-]+\/[\w.-]+(@.+)?$/.test(s)) {
      return zh ? 'Git 仓库（优先预编译包，无则克隆源码）' : 'Git repository (prebuilt first, clone fallback)'
    }
    return zh ? '本机目录（直接复制已构建产物）' : 'Local directory (copy built bundle)'
  }

  const handleConfirmInstall = async () => {
    const src = installSource.trim()
    if (!src || !installAck) return
    const subdir = installSubdir.trim()
    const force = installForce
    setConfirmInstallOpen(false)
    setInstallAck(false)
    await runMgmt(async () => {
      const res = await pluginConfigs.install({
        source: src,
        subdir: subdir || undefined,
        force,
        confirmed: true,
        mode: installMode,
      })
      notify(res.message || (zh ? `已安装插件 ${res.plugin.id}` : `Installed ${res.plugin.id}`))
      setInstallSource('')
      setInstallSubdir('')
      await refreshPlugins()
      void loadCatalog()
    })
  }

  const handleToggleEnabled = async (p: PluginConfigTool) => {
    const next = !p.enabled
    await runMgmt(async () => {
      await pluginConfigs.setEnabled(p.id, next)
      await refreshPlugins()
      notify(zh ? `插件「${p.name}」已${next ? '启用' : '停用'}` : `${p.name} ${next ? 'enabled' : 'disabled'}`)
    })
  }

  const handleConfirmRemove = async () => {
    if (!removeTarget) return
    const target = removeTarget
    setRemoveTarget(null)
    await runMgmt(async () => {
      const res = await pluginConfigs.remove(target.id, true)
      notify(res.message || (zh ? `已卸载 ${target.name}` : `Removed ${target.name}`))
      await refreshPlugins()
      void loadCatalog()
    })
  }

  const changeRuntime = async (id: string, mode: string) => {
    try {
      await settingsApi.set('plugin_runtime', { id, mode })
      await refreshPlugins()
      notify(
        zh
          ? `已切换为${mode === 'inprocess' ? '进程内运行' : '独立进程运行'}，立即生效`
          : `Switched to ${mode === 'inprocess' ? 'in-process' : 'subprocess'} mode`,
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleLang = async (next: Lang) => {
    if (next === lang) return
    setLang(next)
    try {
      await settingsApi.set('ui_language', next)
      notify(next === 'zh-CN' ? '界面语言已保存' : 'Language saved')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleTheme = async (next: ThemeMode) => {
    if (next === activeTheme) return
    window.dispatchEvent(new CustomEvent(PANEL_THEME_EVENT, { detail: next }))
    setData((prev) => (prev ? { ...prev, config: { ...prev.config, wall: { ...prev.config.wall, theme: next } } } : prev))
    try {
      await settingsApi.set('theme', next)
      notify(zh ? '外观模式已保存' : 'Appearance saved')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleSkin = async (next: ThemeSkin) => {
    if (next === activeSkin) return
    window.dispatchEvent(new CustomEvent(PANEL_SKIN_EVENT, { detail: next }))
    setData((prev) => (prev ? { ...prev, config: { ...prev.config, wall: { ...prev.config.wall, skin: next } } } : prev))
    try {
      await settingsApi.set('skin', next)
      notify(zh ? '配色皮肤已保存' : 'Skin saved')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const normalizedAppName = appNameInput.split(/\s+/).filter(Boolean).join(' ')
  const isAppNameDirty = normalizedAppName !== savedAppName

  const handleSaveAppName = async () => {
    if (normalizedAppName.length > MAX_APP_NAME) {
      notify(
        zh ? `应用名称最多 ${MAX_APP_NAME} 个字符` : `App name must be ${MAX_APP_NAME} characters or fewer`,
        'error',
      )
      return
    }
    setSavingAppName(true)
    try {
      await settingsApi.set('app_name', normalizedAppName)
      setAppNameInput(normalizedAppName)
      setSavedAppName(normalizedAppName)
      setData((prev) => (prev ? { ...prev, config: { ...prev.config, app_name: normalizedAppName } } : prev))
      window.dispatchEvent(new CustomEvent(APP_NAME_EVENT, { detail: normalizedAppName }))
      notify(
        normalizedAppName
          ? (zh ? '应用名称已保存' : 'App name saved')
          : (zh ? `已恢复默认名称 ${DEFAULT_APP_NAME}` : `Reset to default name ${DEFAULT_APP_NAME}`),
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSavingAppName(false)
    }
  }

  const isLauncherDirty =
    hotkey.trim() !== savedHotkey.trim() || Math.max(15, Number(idleSecs) || 180) !== savedIdleSecs

  const handleSaveLauncher = async () => {
    const nextHotkey = hotkey.trim()
    const nextIdle = Math.max(15, Number(idleSecs) || 180)
    setSavingLauncher(true)
    try {
      await settingsApi.patch({
        'hotkeys.toggle_panel': nextHotkey,
        'launcher.idle_destroy_seconds': nextIdle,
      })
      setSavedHotkey(nextHotkey)
      setSavedIdleSecs(nextIdle)
      setIdleSecs(nextIdle)
      notify(zh ? '启动器配置已保存到 ihub.yaml' : 'Launcher config saved to ihub.yaml')
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSavingLauncher(false)
    }
  }

  const activeTheme = data?.config.wall.theme ?? 'dark'
  const activeSkin = data?.config.wall.skin ?? 'ihub'
  const configPath = data?.path ?? '~/.ihub/ihub.yaml'
  const isolationMode = data?.config.plugins.panel_isolation ?? 'subdomain'

  const pluginCounts = useMemo(() => {
    let running = 0
    let inprocess = 0
    let disabled = 0
    let external = 0
    for (const p of plugins) {
      if (!p.enabled) disabled++
      else if (p.inprocess_only || p.runtime === 'inprocess') inprocess++
      else if (p.running) running++
      if (p.installed_external) external++
    }
    return { all: plugins.length, running, inprocess, disabled, external }
  }, [plugins])

  const filteredPlugins = useMemo(() => {
    const q = pluginQuery.trim().toLowerCase()
    return plugins.filter((p) => {
      if (pluginFilter === 'running' && (!p.enabled || p.inprocess_only || p.runtime === 'inprocess' || !p.running)) return false
      if (pluginFilter === 'inprocess' && (!p.enabled || (!p.inprocess_only && p.runtime !== 'inprocess'))) return false
      if (pluginFilter === 'disabled' && p.enabled) return false
      if (pluginFilter === 'external' && !p.installed_external) return false
      if (q && !`${p.name} ${p.id} ${p.description ?? ''}`.toLowerCase().includes(q)) return false
      return true
    })
  }, [plugins, pluginFilter, pluginQuery])

  const filteredCatalog = useMemo(() => {
    const q = pluginQuery.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((c) => `${c.name} ${c.id} ${c.description ?? ''} ${c.repo ?? ''}`.toLowerCase().includes(q))
  }, [catalog, pluginQuery])

  const renderStatusBadge = (p: PluginConfigTool) => {
    if (!p.enabled) {
      return (
        <span className="ui-badge">
          <span className="ui-dot ui-dot--idle" />
          {zh ? '已停用' : 'Disabled'}
        </span>
      )
    }
    if (p.inprocess_only || p.runtime === 'inprocess') {
      return (
        <span className="ui-badge ui-badge--identity">
          <span className="ui-dot ui-dot--ok" />
          {zh ? '进程内' : 'In-process'}
        </span>
      )
    }
    if (p.running) {
      return (
        <span className="ui-badge ui-badge--ok">
          <span className="ui-dot ui-dot--ok" />
          {zh ? '运行中' : 'Running'}
        </span>
      )
    }
    return (
      <span className="ui-badge">
        <span className="ui-dot ui-dot--idle" />
        {zh ? '休眠' : 'Idle'}
      </span>
    )
  }

  const navItems: { id: SettingsTab; label: string; icon: IconName; count?: number }[] = [
    { id: 'general', label: zh ? '常规' : 'General', icon: 'palette' },
    { id: 'plugins', label: zh ? '插件' : 'Plugins', icon: 'plugin', count: plugins.length },
    { id: 'capsules', label: zh ? '胶囊' : 'Capsules', icon: 'capsule' },
    { id: 'system', label: zh ? '系统与安全' : 'System', icon: 'shield' },
  ]

  const filterChips: { id: PluginFilter; label: string; count: number }[] = [
    { id: 'all', label: zh ? '全部' : 'All', count: pluginCounts.all },
    { id: 'running', label: zh ? '运行中' : 'Running', count: pluginCounts.running },
    { id: 'inprocess', label: zh ? '进程内' : 'In-process', count: pluginCounts.inprocess },
    { id: 'external', label: zh ? '外部安装' : 'External', count: pluginCounts.external },
    { id: 'disabled', label: zh ? '已停用' : 'Disabled', count: pluginCounts.disabled },
  ]

  return (
    <div className="st-shell">
      {/* Left sub-navigation rail */}
      <nav className="st-nav" aria-label={zh ? '设置分类' : 'Settings sections'}>
        <div className="st-nav__top">
          {onBack && (
            <button type="button" onClick={onBack} className="st-nav__back" title={zh ? '返回应用' : 'Back to app'}>
              <Icon name="chevronLeft" size={16} />
              <span>{zh ? '返回应用' : 'Back to app'}</span>
            </button>
          )}
        </div>

        <div className="st-nav__body">
          <div className="st-nav__group">{zh ? '设置' : 'Settings'}</div>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setActiveTab(item.id)
                onTabChange?.(item.id)
              }}
              aria-current={activeTab === item.id ? 'page' : undefined}
              className={`st-nav__item${activeTab === item.id ? ' is-active' : ''}`}
            >
              <Icon name={item.icon} size={15} />
              <span className="st-nav__label">{item.label}</span>
              {typeof item.count === 'number' && <span className="st-nav__count">{item.count}</span>}
            </button>
          ))}
        </div>

        <div className="st-nav__meta">
          <span className="ui-meta ui-mono truncate" title={configPath}>
            ihub {health?.version ? `v${health.version}` : ''}
          </span>
          <span className="ui-meta truncate" title={configPath}>
            {configPath}
          </span>
        </div>
      </nav>

      {/* Main settings canvas */}
      <div className="st-content">
        <div className="st-content__inner">
        {/* ── Tab: General & Appearance ─────────────────────────── */}
        {activeTab === 'general' && (
          <>
            <header className="st-header">
              <div>
                <h2 className="st-header__title">{zh ? '常规与外观' : 'General & Appearance'}</h2>
                <p className="st-header__desc">
                  {zh ? '所有修改自动写入 ihub.yaml，并完整保留你的注释与键顺序。' : 'Changes are saved to ihub.yaml while preserving comments and key order.'}
                </p>
              </div>
            </header>

            <section className="st-card">
              <div className="st-card__head">
                <h3 className="st-card__title">
                  <Icon name="palette" size={14} />
                  {zh ? '基本与外观' : 'Identity & Appearance'}
                </h3>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <label htmlFor="st-app-name" className="st-row__label">
                    {zh ? '应用名称' : 'App Name'}
                  </label>
                  <p className="st-row__desc">
                    {zh
                      ? `显示在页头、侧栏、标签页与托盘（留空恢复 ${DEFAULT_APP_NAME}，托盘重启生效）。`
                      : `Shown in header, sidebar, tab title, and tray (empty resets to ${DEFAULT_APP_NAME}; restart for tray).`}
                  </p>
                </div>
                <div className="st-row__ctrl">
                  <input
                    id="st-app-name"
                    value={appNameInput}
                    maxLength={MAX_APP_NAME}
                    onChange={(e) => setAppNameInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && isAppNameDirty && !savingAppName) {
                        void handleSaveAppName()
                      }
                    }}
                    placeholder={DEFAULT_APP_NAME}
                    className="ui-input"
                    style={{ width: 170 }}
                  />
                  <button
                    type="button"
                    className={`ui-btn${isAppNameDirty ? ' ui-btn--primary' : ''}`}
                    disabled={!isAppNameDirty || savingAppName}
                    onClick={() => void handleSaveAppName()}
                  >
                    {savingAppName ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存' : 'Save')}
                  </button>
                </div>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '界面语言' : 'Interface Language'}</span>
                  <p className="st-row__desc">{zh ? '应用于桌面端、启动器及所有内置面板。' : 'Applied across desktop, launcher, and built-in panels.'}</p>
                </div>
                <div className="st-row__ctrl">
                  <div className="ui-segmented" role="group" aria-label={zh ? '界面语言' : 'Interface Language'}>
                    {LANGUAGES.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={lang === item.id}
                        onClick={() => void handleLang(item.id)}
                        className="ui-segmented__item"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '亮暗模式' : 'Theme Mode'}</span>
                  <p className="st-row__desc">{zh ? '与配色皮肤正交组合，共 10 套视觉方案。' : 'Combines orthogonally with all 5 skins (10 presets).'}</p>
                </div>
                <div className="st-row__ctrl">
                  <div className="ui-segmented" role="group" aria-label={zh ? '亮暗模式' : 'Theme Mode'}>
                    {(['dark', 'light'] as ThemeMode[]).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={activeTheme === mode}
                        onClick={() => void handleTheme(mode)}
                        className="ui-segmented__item"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        <Icon name={mode === 'dark' ? 'moon' : 'sun'} size={13} />
                        {mode === 'dark' ? (zh ? '深色' : 'Dark') : (zh ? '浅色' : 'Light')}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="st-row st-row--stack">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '配色皮肤' : 'Color Skin'}</span>
                  <p className="st-row__desc">{zh ? '同时控制强调色、圆角几何与底色温润度。' : 'Adjusts accent palette, corner geometry, and surface warmth.'}</p>
                </div>
                <div className="st-skins" role="radiogroup" aria-label={zh ? '配色皮肤' : 'Color Skin'}>
                  {SKINS.map((sk) => {
                    const selected = activeSkin === sk
                    return (
                      <button
                        key={sk}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => void handleSkin(sk)}
                        className={`st-skin${selected ? ' is-active' : ''}`}
                      >
                        {selected && (
                          <span className="st-skin__check" aria-hidden="true">
                            <Icon name="check" size={10} strokeWidth={2.5} />
                          </span>
                        )}
                        <span data-skin-swatch={sk} className="st-skin__swatch" aria-hidden="true" />
                        <span className="st-skin__name">{zh ? SKIN_LABELS[sk].zh : SKIN_LABELS[sk].en}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </section>

            <section className="st-card">
              <div className="st-card__head">
                <h3 className="st-card__title">
                  <Icon name="keyboard" size={14} />
                  {zh ? '启动器与低内存回收' : 'Launcher & Memory Lifecycle'}
                </h3>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <label htmlFor="st-hotkey" className="st-row__label">
                    {zh ? '全局快捷键' : 'Global Hotkey'}
                  </label>
                  <p className="st-row__desc">
                    {zh ? '随时唤起或隐藏桌面启动器面板（重启应用生效）。' : 'Toggle the floating launcher from anywhere (restart to apply).'}
                  </p>
                </div>
                <div className="st-row__ctrl">
                  <input
                    id="st-hotkey"
                    value={hotkey}
                    onChange={(e) => setHotkey(e.target.value)}
                    className="ui-input ui-mono"
                    style={{ width: 210 }}
                    placeholder="Option+Shift+Space"
                  />
                </div>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <label htmlFor="st-idle" className="st-row__label">
                    {zh ? '空闲自动销毁' : 'Idle Auto-Destroy'}
                  </label>
                  <p className="st-row__desc">
                    {zh ? '隐藏后快速复用，超时销毁 WebView 回到零常驻内存（最低 15 秒）。' : 'Keeps panel warm briefly for instant reopen, then destroys WebView (min 15s).'}
                  </p>
                </div>
                <div className="st-row__ctrl">
                  <div className="st-input-group">
                    <input
                      id="st-idle"
                      type="number"
                      min={15}
                      value={idleSecs}
                      onChange={(e) => setIdleSecs(Number(e.target.value))}
                      className="ui-input ui-mono"
                    />
                    <span className="st-input-group__unit">{zh ? '秒' : 'sec'}</span>
                  </div>
                </div>
              </div>

              <div className="st-card__foot">
                <span className="ui-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className={`ui-dot ${isLauncherDirty ? 'ui-dot--warn' : 'ui-dot--ok'}`} />
                  {isLauncherDirty
                    ? (zh ? '有未保存的更改' : 'Unsaved changes')
                    : (zh ? '与配置同步' : 'Synced with config')}
                </span>
                <div style={{ display: 'flex', gap: 8 }}>
                  {isLauncherDirty && (
                    <button
                      type="button"
                      className="ui-btn ui-btn--ghost"
                      onClick={() => {
                        setHotkey(savedHotkey)
                        setIdleSecs(savedIdleSecs)
                      }}
                    >
                      {zh ? '撤销' : 'Reset'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-btn ui-btn--primary"
                    disabled={!isLauncherDirty || savingLauncher}
                    onClick={() => void handleSaveLauncher()}
                  >
                    {savingLauncher ? (zh ? '保存中…' : 'Saving…') : (zh ? '保存更改' : 'Save Changes')}
                  </button>
                </div>
              </div>
            </section>
          </>
        )}

        {/* ── Tab: Plugins ──────────────────────────────────────── */}
        {activeTab === 'plugins' && (
          <>
            <header className="st-header">
              <div>
                <h2 className="st-header__title">{zh ? '插件管理' : 'Plugins'}</h2>
                <p className="st-header__desc">
                  {zh
                    ? `共 ${plugins.length} 个已装插件 · ${pluginCounts.running} 个独立进程运行中 · ${pluginCounts.inprocess} 个进程内零开销。`
                    : `${plugins.length} installed · ${pluginCounts.running} subprocesses active · ${pluginCounts.inprocess} in-process.`}
                </p>
              </div>
            </header>

            <div className="st-toolbar">
              <div className="ui-segmented" role="tablist" aria-label={zh ? '插件视图' : 'Plugin views'}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginsSubTab === 'installed'}
                  aria-pressed={pluginsSubTab === 'installed'}
                  className="ui-segmented__item"
                  onClick={() => setPluginsSubTab('installed')}
                >
                  {zh ? `已安装 (${plugins.length})` : `Installed (${plugins.length})`}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginsSubTab === 'catalog'}
                  aria-pressed={pluginsSubTab === 'catalog'}
                  className="ui-segmented__item"
                  onClick={() => setPluginsSubTab('catalog')}
                >
                  {zh ? `插件目录 (${catalog.length})` : `Catalog (${catalog.length})`}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pluginsSubTab === 'install'}
                  aria-pressed={pluginsSubTab === 'install'}
                  className="ui-segmented__item"
                  onClick={() => setPluginsSubTab('install')}
                >
                  {zh ? '手动安装' : 'Install'}
                </button>
              </div>

              {pluginsSubTab !== 'install' && (
                <div className="st-search">
                  <Icon name="search" size={14} className="st-search__icon" />
                  <input
                    value={pluginQuery}
                    onChange={(e) => setPluginQuery(e.target.value)}
                    placeholder={zh ? '搜索插件名称或 ID…' : 'Search plugins…'}
                    aria-label={zh ? '搜索插件' : 'Search plugins'}
                    className="ui-input"
                  />
                  {pluginQuery && (
                    <button
                      type="button"
                      className="st-search__clear"
                      onClick={() => setPluginQuery('')}
                      aria-label={zh ? '清空搜索' : 'Clear search'}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </div>
              )}
            </div>

            {pluginsSubTab === 'installed' && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                  <div className="st-filters">
                    {filterChips.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => setPluginFilter(chip.id)}
                        className={`st-pill${pluginFilter === chip.id ? ' is-active' : ''}`}
                      >
                        <span>{chip.label}</span>
                        <span className="st-pill__n">{chip.count}</span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="ui-btn ui-btn--ghost ui-btn--sm"
                    disabled={pluginsLoading}
                    onClick={() => void refreshPlugins()}
                  >
                    <Icon name="refresh" size={13} className={pluginsLoading ? 'st-spin' : undefined} />
                    {zh ? '刷新' : 'Refresh'}
                  </button>
                </div>

                <div className="st-card">
                  {filteredPlugins.length === 0 ? (
                    <div className="st-empty">
                      <Icon name="plugin" size={20} />
                      <span>{zh ? '没有匹配的插件' : 'No matching plugins'}</span>
                      {(pluginQuery || pluginFilter !== 'all') && (
                        <button
                          type="button"
                          className="ui-btn ui-btn--sm"
                          onClick={() => {
                            setPluginQuery('')
                            setPluginFilter('all')
                          }}
                        >
                          {zh ? '清除筛选' : 'Clear filters'}
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredPlugins.map((p) => (
                      <div key={p.id} className={`st-plugin-row${!p.enabled ? ' is-disabled' : ''}`}>
                        <span className="st-plugin-icon">
                          <ToolIcon icon={toolIcons[p.id]} fallback="plugin" size={16} />
                        </span>

                        <div className="st-plugin-main">
                          <div className="st-plugin-title">
                            <span className="st-plugin-name">{p.name}</span>
                            {renderStatusBadge(p)}
                          </div>
                          <div className="st-plugin-meta">
                            <span className="ui-mono">{p.id}</span>
                            <span>·</span>
                            <span className="ui-mono">v{p.version ?? '0.1.0'}</span>
                            {p.installed_external && (
                              <>
                                <span>·</span>
                                <span>{zh ? '外部' : 'external'}</span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="st-plugin-actions">
                          {p.can_inprocess && !p.inprocess_only && (
                            <div
                              className="ui-segmented st-runtime-seg"
                              role="group"
                              aria-label={zh ? `${p.name} 运行方式` : `${p.name} runtime mode`}
                            >
                              <button
                                type="button"
                                aria-pressed={(p.runtime ?? 'process') === 'inprocess'}
                                disabled={!p.enabled || actionBusy}
                                title={zh ? '进程内（0 子进程，零 IPC 开销）' : 'In-process (0 subprocesses, no IPC overhead)'}
                                onClick={() => {
                                  if ((p.runtime ?? 'process') !== 'inprocess') void changeRuntime(p.id, 'inprocess')
                                }}
                                className="ui-segmented__item"
                              >
                                {zh ? '进程内' : 'In-process'}
                              </button>
                              <button
                                type="button"
                                aria-pressed={(p.runtime ?? 'process') === 'process'}
                                disabled={!p.enabled || actionBusy}
                                title={zh ? '独立进程（隔离运行，空闲自动回收）' : 'Subprocess (isolated, auto-reaped when idle)'}
                                onClick={() => {
                                  if ((p.runtime ?? 'process') !== 'process') void changeRuntime(p.id, 'process')
                                }}
                                className="ui-segmented__item"
                              >
                                {zh ? '独立进程' : 'Subprocess'}
                              </button>
                            </div>
                          )}

                          <span className="st-plugin-slot">
                            {p.has_panel && p.panel_url && p.enabled && (
                              <a
                                href={p.panel_url}
                                target="_blank"
                                rel="noreferrer"
                                className="st-icon-btn"
                                title={zh ? '打开独立面板' : 'Open panel'}
                                aria-label={zh ? `打开 ${p.name} 面板` : `Open ${p.name} panel`}
                              >
                                <Icon name="arrowUpRight" size={14} />
                              </a>
                            )}
                          </span>

                          {!p.inprocess_only && (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={p.enabled}
                              aria-label={p.enabled ? (zh ? `停用 ${p.name}` : `Disable ${p.name}`) : (zh ? `启用 ${p.name}` : `Enable ${p.name}`)}
                              title={p.enabled ? (zh ? '停用插件' : 'Disable plugin') : (zh ? '启用插件' : 'Enable plugin')}
                              disabled={actionBusy}
                              onClick={() => void handleToggleEnabled(p)}
                              className="st-switch"
                            >
                              <span className="st-switch__thumb" />
                            </button>
                          )}

                          <span className="st-plugin-slot">
                            {p.installed_external && (
                              <button
                                type="button"
                                className="st-icon-btn st-icon-btn--danger"
                                title={zh ? '卸载插件' : 'Remove plugin'}
                                aria-label={zh ? `卸载 ${p.name}` : `Remove ${p.name}`}
                                disabled={actionBusy}
                                onClick={() => setRemoveTarget(p)}
                              >
                                <Icon name="trash" size={14} />
                              </button>
                            )}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}

            {pluginsSubTab === 'catalog' && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <span className="ui-meta">
                    {zh ? '来源：ihub-plugins 官方索引，优先下载预编译 Release 包。' : 'Source: ihub-plugins registry (prebuilt Release bundles preferred).'}
                  </span>
                  <button
                    type="button"
                    className="ui-btn ui-btn--sm"
                    onClick={() => void loadCatalog()}
                    disabled={catalogLoading}
                  >
                    <Icon name="refresh" size={13} className={catalogLoading ? 'st-spin' : undefined} />
                    {catalogLoading ? (zh ? '刷新中…' : 'Loading…') : (zh ? '刷新目录' : 'Refresh')}
                  </button>
                </div>

                {filteredCatalog.length === 0 ? (
                  <div className="st-card">
                    <div className="st-empty">
                      <Icon name="globe" size={20} />
                      <span>
                        {catalogLoading
                          ? (zh ? '正在加载插件目录…' : 'Loading catalog…')
                          : (zh ? '暂无匹配的目录项（离线时可稍后刷新）' : 'No matching catalog entries (try refreshing when online).')}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="st-catalog-grid">
                    {filteredCatalog.map((c) => (
                      <article key={c.id} className="st-catalog-card">
                        <div className="st-catalog-card__head">
                          <span className="st-plugin-icon">
                            <ToolIcon icon={toolIcons[c.id]} fallback="plugin" size={16} />
                          </span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <span className="st-plugin-name">{c.name}</span>
                              {c.builtin ? (
                                <span className="ui-badge ui-badge--identity">{zh ? '内置' : 'Built-in'}</span>
                              ) : c.installed ? (
                                <span className="ui-badge ui-badge--ok">v{c.installed_version || c.version}</span>
                              ) : (
                                <span className="ui-badge">{zh ? '可安装' : 'Available'}</span>
                              )}
                            </div>
                            <div className="ui-meta ui-mono truncate" style={{ marginTop: 2 }}>
                              {c.id}
                            </div>
                          </div>
                        </div>

                        <p className="st-catalog-card__desc">{c.description}</p>

                        <div className="st-catalog-card__foot">
                          <span className="ui-meta ui-mono truncate" title={c.repo}>
                            {c.repo}
                          </span>
                          {!c.builtin && (
                            <button
                              type="button"
                              onClick={() => openCatalogInstall(c)}
                              disabled={actionBusy}
                              className={`ui-btn ui-btn--sm${c.installed ? '' : ' ui-btn--primary'}`}
                            >
                              {c.installed ? (zh ? '重装 / 更新' : 'Update') : (zh ? '安装' : 'Install')}
                            </button>
                          )}
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </>
            )}

            {pluginsSubTab === 'install' && (
              <>
                <section className="st-card">
                  <div className="st-card__head">
                    <h3 className="st-card__title">
                      <Icon name="plus" size={14} />
                      {zh ? '从仓库或本地目录安装' : 'Install from repository or local bundle'}
                    </h3>
                  </div>

                  <div className="st-row st-row--stack">
                    <label htmlFor="st-src" className="st-row__label">
                      {zh ? '插件来源' : 'Plugin source'}
                    </label>
                    <input
                      id="st-src"
                      value={installSource}
                      onChange={(e) => setInstallSource(e.target.value)}
                      placeholder={zh ? '例如 owner/repo、git 地址或本机已构建目录' : 'e.g. owner/repo, git URL, or local bundle path'}
                      className="ui-input ui-mono"
                    />
                  </div>

                  <div className="st-row">
                    <div className="st-row__info">
                      <label htmlFor="st-subdir" className="st-row__label">
                        {zh ? '子目录（可选）' : 'Subdirectory (optional)'}
                      </label>
                      <p className="st-row__desc">{zh ? '仅当插件位于 monorepo 子路径时填写。' : 'Only needed for plugins inside a monorepo.'}</p>
                    </div>
                    <div className="st-row__ctrl">
                      <input
                        id="st-subdir"
                        value={installSubdir}
                        onChange={(e) => setInstallSubdir(e.target.value)}
                        placeholder="plugins/foo"
                        className="ui-input ui-mono"
                        style={{ width: 200 }}
                      />
                    </div>
                  </div>

                  <div className="st-row">
                    <div className="st-row__info">
                      <span className="st-row__label">{zh ? '安装方式' : 'Install method'}</span>
                      <p className="st-row__desc">{zh ? '默认优先下载匹配的预编译 Release 包。' : 'Defaults to prebuilt Release bundle with git fallback.'}</p>
                    </div>
                    <div className="st-row__ctrl">
                      <select
                        aria-label={zh ? '安装方式' : 'Install method'}
                        value={installMode}
                        onChange={(e) => setInstallMode(e.target.value as 'auto' | 'release' | 'git')}
                        className="st-select"
                      >
                        <option value="auto">{zh ? '自动（推荐）' : 'Auto (recommended)'}</option>
                        <option value="release">{zh ? '仅预编译包' : 'Release only'}</option>
                        <option value="git">{zh ? '仅 Git 源码' : 'Git clone only'}</option>
                      </select>
                    </div>
                  </div>

                  <div className="st-row">
                    <div className="st-row__info">
                      <span className="st-row__label">{zh ? '覆盖已存在插件' : 'Overwrite existing'}</span>
                      <p className="st-row__desc">{zh ? '允许替换同 ID 的已安装版本（等同 --force）。' : 'Replace an already installed plugin with the same ID (--force).'}</p>
                    </div>
                    <div className="st-row__ctrl">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={installForce}
                        aria-label={zh ? '覆盖已存在的同名插件' : 'Overwrite existing plugin'}
                        onClick={() => setInstallForce((v) => !v)}
                        className="st-switch"
                      >
                        <span className="st-switch__thumb" />
                      </button>
                    </div>
                  </div>

                  <div className="st-card__foot">
                    <span className="ui-meta">{zh ? '下一步会弹出来源确认框。' : 'Next step opens a confirmation dialog.'}</span>
                    <button
                      type="button"
                      disabled={!installSource.trim() || actionBusy}
                      onClick={() => {
                        setInstallAck(false)
                        setConfirmInstallOpen(true)
                      }}
                      className="ui-btn ui-btn--primary"
                    >
                      {zh ? '继续安装…' : 'Continue…'}
                    </button>
                  </div>
                </section>

                <div className="ui-notice">
                  <Icon name="info" size={16} className="ui-notice__icon" />
                  <div className="ui-notice__body">
                    <div className="ui-notice__title">{zh ? '安全提示' : 'Security note'}</div>
                    <div>
                      {zh
                        ? '纯 Go 插件仓库请优先通过预编译 Release 包安装，或直接指定包含 manifest.json 与二进制的本地目录。第三方插件将在你的用户权限下执行。'
                        : 'For pure-Go plugins, prefer prebuilt Release bundles or a built local directory containing manifest.json and its binary. Third-party plugins run under your user account.'}
                    </div>
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {/* ── Tab: Capsules Library ─────────────────────────────── */}
        {activeTab === 'capsules' && (
          <Suspense fallback={<div className="ui-meta" style={{ padding: 24 }}>{zh ? '正在加载胶囊管理…' : 'Loading capsules…'}</div>}>
            <CapsulesSection zh={zh} notify={notify} runMgmt={runMgmt} />
          </Suspense>
        )}

        {/* ── Tab: System & Security ────────────────────────────── */}
        {activeTab === 'system' && (
          <>
            <header className="st-header">
              <div>
                <h2 className="st-header__title">{zh ? '系统与安全' : 'System & Security'}</h2>
                <p className="st-header__desc">
                  {zh ? '查看运行态概况、主配置文件路径与远程管理令牌配对方式。' : 'Runtime summary, config file location, and management token pairing.'}
                </p>
              </div>
            </header>

            <section className="st-card">
              <div className="st-stats">
                <div className="st-stat">
                  <div className="st-stat__label">{zh ? '版本' : 'Version'}</div>
                  <div className="st-stat__value ui-mono">v{health?.version ?? '0.1.0'}</div>
                </div>
                <div className="st-stat">
                  <div className="st-stat__label">{zh ? '运行模式' : 'Mode'}</div>
                  <div className="st-stat__value">{health?.mode === 'server' ? (zh ? '服务端' : 'Server') : (zh ? '桌面端' : 'Desktop')}</div>
                </div>
                <div className="st-stat">
                  <div className="st-stat__label">{zh ? '已装插件' : 'Plugins'}</div>
                  <div className="st-stat__value">{health?.plugins_total ?? plugins.length}</div>
                </div>
                <div className="st-stat">
                  <div className="st-stat__label">{zh ? '活跃子进程' : 'Active Procs'}</div>
                  <div className="st-stat__value">{health?.plugins_running ?? pluginCounts.running}</div>
                </div>
              </div>
            </section>

            <section className="st-card">
              <div className="st-card__head">
                <h3 className="st-card__title">
                  <Icon name="folder" size={14} />
                  {zh ? '配置与隔离' : 'Configuration & Isolation'}
                </h3>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '主配置文件' : 'Main config file'}</span>
                  <p className="st-row__desc">{zh ? '根目录仅保留 ihub.yaml 与 .env，其余状态与插件数据均分目录存放。' : 'Only ihub.yaml and .env live at the root; state and plugin data are isolated.'}</p>
                </div>
                <div className="st-row__ctrl" style={{ maxWidth: '100%' }}>
                  <div className="st-code-box">
                    <code title={configPath}>{configPath}</code>
                    <button
                      type="button"
                      className="st-icon-btn"
                      style={{ width: 22, height: 22 }}
                      onClick={() => void copyText('cfg', configPath)}
                      aria-label={zh ? '复制配置文件路径' : 'Copy config path'}
                    >
                      <Icon name={copiedKey === 'cfg' ? 'check' : 'copy'} size={12} />
                    </button>
                  </div>
                </div>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '插件面板隔离' : 'Panel origin isolation'}</span>
                  <p className="st-row__desc">{zh ? '独立子域隔离第三方 HTML，防止插件代码访问宿主管理 API。' : 'Isolates third-party panels on dedicated origins so they cannot call host APIs.'}</p>
                </div>
                <div className="st-row__ctrl">
                  <span className="ui-badge ui-badge--identity ui-mono">{isolationMode}</span>
                </div>
              </div>
            </section>

            <section className="st-card">
              <div className="st-card__head">
                <h3 className="st-card__title">
                  <Icon name="shield" size={14} />
                  {zh ? '管理令牌' : 'Management Token'}
                </h3>
              </div>

              <div className="st-row">
                <div className="st-row__info">
                  <span className="st-row__label">{zh ? '查看本机令牌命令' : 'Host CLI command'}</span>
                  <p className="st-row__desc">
                    {zh
                      ? '本机回环页面自动获取令牌；从手机或远程浏览器管理时需配对一次。'
                      : 'Loopback pages bootstrap automatically; remote browsers pair once with this token.'}
                  </p>
                </div>
                <div className="st-row__ctrl">
                  <div className="st-code-box">
                    <code>ihub auth token</code>
                    <button
                      type="button"
                      className="st-icon-btn"
                      style={{ width: 22, height: 22 }}
                      onClick={() => void copyText('tokcmd', 'ihub auth token')}
                      aria-label={zh ? '复制命令' : 'Copy command'}
                    >
                      <Icon name={copiedKey === 'tokcmd' ? 'check' : 'copy'} size={12} />
                    </button>
                  </div>
                </div>
              </div>

              <div className="st-card__foot">
                <span className="ui-meta">{zh ? '令牌仅保存在当前浏览器标签页会话中。' : 'Stored only in this browser tab session.'}</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn--ghost"
                    onClick={() => {
                      setManagementToken(null)
                      notify(zh ? '已清除当前会话缓存的令牌' : 'Cleared cached session token')
                    }}
                  >
                    {zh ? '清除缓存令牌' : 'Clear Token'}
                  </button>
                  <button
                    type="button"
                    className="ui-btn"
                    onClick={() => {
                      retryAfterTokenRef.current = null
                      setTokenInput('')
                      setTokenModalOpen(true)
                    }}
                  >
                    {zh ? '输入令牌…' : 'Enter Token…'}
                  </button>
                </div>
              </div>
            </section>
          </>
        )}
        </div>
      </div>

      {/* ── Install confirmation modal ────────────────────────────── */}
      <ModalDialog
        open={confirmInstallOpen}
        title={zh ? '确认安装第三方插件' : 'Confirm plugin installation'}
        icon="plugin"
        onClose={() => setConfirmInstallOpen(false)}
        footer={
          <>
            <button type="button" className="ui-btn" onClick={() => setConfirmInstallOpen(false)}>
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="ui-btn ui-btn--primary"
              disabled={!installAck || actionBusy}
              onClick={() => void handleConfirmInstall()}
            >
              {actionBusy ? (zh ? '安装中…' : 'Installing…') : (zh ? '确认安装' : 'Confirm & Install')}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {zh
            ? '安装后插件将在你的账户权限下执行代码并写入其数据目录，请仅安装信任来源的插件。'
            : 'Installed plugins execute code under your user account and write to their data directory. Only install from trusted sources.'}
        </p>
        <div className="st-modal__kv">
          <div className="st-modal__kv-row">
            <span className="st-modal__kv-k">{zh ? '来源' : 'Source'}</span>
            <code className="st-modal__kv-v ui-mono">{installSource.trim()}</code>
          </div>
          <div className="st-modal__kv-row">
            <span className="st-modal__kv-k">{zh ? '类型' : 'Type'}</span>
            <span className="st-modal__kv-v">{sourceKindLabel(installSource)}</span>
          </div>
          {installSubdir.trim() && (
            <div className="st-modal__kv-row">
              <span className="st-modal__kv-k">{zh ? '子目录' : 'Subdir'}</span>
              <code className="st-modal__kv-v ui-mono">{installSubdir.trim()}</code>
            </div>
          )}
          <div className="st-modal__kv-row">
            <span className="st-modal__kv-k">{zh ? '覆盖同名' : 'Overwrite'}</span>
            <span className="st-modal__kv-v">{installForce ? (zh ? '是' : 'Yes') : (zh ? '否' : 'No')}</span>
          </div>
        </div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span className="ui-meta">{zh ? '安装方式' : 'Install method'}</span>
          <select
            aria-label={zh ? '安装方式' : 'Install method'}
            value={installMode}
            onChange={(e) => setInstallMode(e.target.value as 'auto' | 'release' | 'git')}
            className="st-select"
            style={{ width: '100%', height: 32 }}
          >
            <option value="auto">{zh ? '自动：优先预编译 Release 包，无则克隆源码' : 'Auto: prebuilt Release bundle first, git fallback'}</option>
            <option value="release">{zh ? '仅预编译 Release 包（下载二进制）' : 'Prebuilt Release bundle only (binary)'}</option>
            <option value="git">{zh ? '仅克隆 Git 源码仓库' : 'Git clone source only'}</option>
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, color: 'var(--ink-text)', cursor: 'pointer' }}>
          <input type="checkbox" checked={installAck} onChange={(e) => setInstallAck(e.target.checked)} style={{ marginTop: 3 }} />
          <span>{zh ? '我确认该来源可信，授权在本机安装并允许其运行' : 'I trust this source and authorize installing and running it on this machine'}</span>
        </label>
      </ModalDialog>

      {/* ── Remove confirmation modal ─────────────────────────────── */}
      <ModalDialog
        open={Boolean(removeTarget)}
        title={removeTarget ? (zh ? `卸载「${removeTarget.name}」？` : `Remove ${removeTarget.name}?`) : ''}
        icon="trash"
        small
        onClose={() => setRemoveTarget(null)}
        footer={
          <>
            <button type="button" className="ui-btn" onClick={() => setRemoveTarget(null)}>
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="ui-btn ui-btn--danger"
              disabled={actionBusy}
              onClick={() => void handleConfirmRemove()}
            >
              {zh ? '确认卸载' : 'Confirm Remove'}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {zh
            ? '将停止该插件进程并删除其安装目录，data/ 目录下的用户数据会保留。'
            : 'Stops the plugin process and removes its installed directory. User data in data/ is kept.'}
        </p>
      </ModalDialog>

      {/* ── Remote management token modal ─────────────────────────── */}
      <ModalDialog
        open={tokenModalOpen}
        title={zh ? '管理令牌配对' : 'Management token'}
        icon="shield"
        onClose={() => {
          setTokenModalOpen(false)
          retryAfterTokenRef.current = null
        }}
        footer={
          <>
            <button
              type="button"
              className="ui-btn"
              onClick={() => {
                setTokenModalOpen(false)
                retryAfterTokenRef.current = null
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="ui-btn ui-btn--primary"
              disabled={!tokenInput.trim() || actionBusy}
              onClick={() => void submitManagementToken()}
            >
              {zh ? '确认并继续' : 'Continue'}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {zh
            ? '请在宿主电脑终端运行 ihub auth token 查看并粘贴到下方（仅保存在本次浏览器标签会话中）。'
            : 'Run `ihub auth token` on the host machine and paste it below (kept only in this tab session).'}
        </p>
        <input
          type="password"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitManagementToken()
          }}
          placeholder={zh ? '粘贴管理令牌' : 'Paste management token'}
          autoFocus
          className="ui-input ui-mono"
        />
      </ModalDialog>

      {/* ── Floating toast (zero layout shift) ────────────────────── */}
      {toast && (
        <div
          role="status"
          className={`st-toast${toast.tone === 'error' ? ' st-toast--error' : ''}`}
          onClick={() => setToast(null)}
        >
          <Icon name={toast.tone === 'error' ? 'warning' : 'check'} size={14} className="st-toast__icon" />
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  )
}
