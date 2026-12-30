import { useEffect, useRef, useState } from 'react'
import { ApiError, pluginConfigs, setManagementToken, settings as settingsApi, type CatalogPlugin, type PluginConfigTool, type SettingsResponse } from '../api'
import { LANGUAGES, useI18n, type Lang } from '../i18n'
import { PANEL_SKIN_EVENT, PANEL_THEME_EVENT, SKINS, type ThemeMode, type ThemeSkin } from '../panelPrefs'

interface SettingsProps {
  onBack?: () => void
}

const SKIN_LABELS: Record<ThemeSkin, { en: string; zh: string }> = {
  ihub: { en: 'ihub (Default)', zh: 'ihub（默认）' },
  moss: { en: 'Moss', zh: '苔绿 Moss' },
  cyber: { en: 'Cyber', zh: '赛博 Cyber' },
  sublucis: { en: 'Sublucis', zh: '潜影 Sublucis' },
  vermilion: { en: 'Vermilion', zh: '朱砂 Vermilion' },
}

export default function Settings({ onBack }: SettingsProps) {
  const { lang, setLang } = useI18n()
  const zh = lang === 'zh-CN'

  const [data, setData] = useState<SettingsResponse | null>(null)
  const [plugins, setPlugins] = useState<PluginConfigTool[]>([])
  const [hotkey, setHotkey] = useState('Option+Shift+Space')
  const [idleSecs, setIdleSecs] = useState(180)
  const [toast, setToast] = useState('')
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
    void (async () => {
      try {
        const [s, p] = await Promise.all([settingsApi.get(), pluginConfigs.list()])
        setData(s)
        setPlugins(p.plugins ?? [])
        void loadCatalog()
        setHotkey(s.config.launcher.hotkey || 'Option+Shift+Space')
        setIdleSecs(s.config.launcher.idle_destroy_seconds || 180)
      } catch {
        /* ignore */
      }
    })()
  }, [lang])

  const notify = (msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast(''), 5000)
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

  const openCatalogInstall = (c: CatalogPlugin) => {
    setInstallSource(c.ref ? `${c.repo}@${c.ref}` : c.repo)
    setInstallSubdir(c.subdir ?? '')
    setInstallForce(c.installed)
    setInstallMode('auto')
    setInstallAck(false)
    setConfirmInstallOpen(true)
  }

  const refreshPlugins = async () => {
    const p = await pluginConfigs.list()
    setPlugins(p.plugins ?? [])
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
      notify(err instanceof Error ? err.message : String(err))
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
    if (retry) await runMgmt(retry)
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
    await runMgmt(
      async () => {
        const res = await pluginConfigs.install({ source: src, subdir: subdir || undefined, force, confirmed: true, mode: installMode })
        notify(res.message || (zh ? `已安装插件 ${res.plugin.id}` : `Installed ${res.plugin.id}`))
        setInstallSource('')
        setInstallSubdir('')
        await refreshPlugins()
        void loadCatalog()
      },
    )
  }

  const handleToggleEnabled = async (p: PluginConfigTool) => {
    const next = !p.enabled
    await runMgmt(async () => {
      await pluginConfigs.setEnabled(p.id, next)
      await refreshPlugins()
      notify(zh ? `插件 ${p.name} 已${next ? '启用' : '停用'}` : `Plugin ${p.name} ${next ? 'enabled' : 'disabled'}`)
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
      const p = await pluginConfigs.list()
      setPlugins(p.plugins ?? [])
      notify(
        zh
          ? `已切换为${mode === 'inprocess' ? '进程内运行' : '独立进程运行'}，立即生效`
          : `Switched to ${mode === 'inprocess' ? 'in-process' : 'subprocess'} mode (effective immediately)`,
      )
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err))
    }
  }

  const handleLang = async (next: Lang) => {
    setLang(next)
    await settingsApi.set('ui_language', next)
    notify(next === 'zh-CN' ? '语言已保存到 ihub.yaml（注释已保留）' : 'Language saved to ihub.yaml (comments preserved)')
  }

  const handleTheme = async (next: ThemeMode) => {
    window.dispatchEvent(new CustomEvent(PANEL_THEME_EVENT, { detail: next }))
    await settingsApi.set('theme', next)
    setData((prev) => (prev ? { ...prev, config: { ...prev.config, wall: { ...prev.config.wall, theme: next } } } : prev))
    notify(zh ? '主题已保存' : 'Theme saved')
  }

  const handleSkin = async (next: ThemeSkin) => {
    window.dispatchEvent(new CustomEvent(PANEL_SKIN_EVENT, { detail: next }))
    await settingsApi.set('skin', next)
    setData((prev) => (prev ? { ...prev, config: { ...prev.config, wall: { ...prev.config.wall, skin: next } } } : prev))
    notify(zh ? '皮肤已保存' : 'Skin saved')
  }

  const handleSaveLauncher = async () => {
    await settingsApi.patch({
      'hotkeys.toggle_panel': hotkey.trim(),
      'launcher.idle_destroy_seconds': Math.max(15, Number(idleSecs) || 180),
    })
    notify(zh ? '启动器配置已保存到 ihub.yaml' : 'Launcher config saved to ihub.yaml')
  }

  const activeTheme = data?.config.wall.theme ?? 'dark'
  const activeSkin = data?.config.wall.skin ?? 'ihub'

  return (
    <div className="mx-auto max-w-3xl p-6 space-y-6" style={{ color: 'var(--ink-text)' }}>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">{zh ? '设置' : 'Settings'}</h1>
          <p className="text-xs mt-1" style={{ color: 'var(--ink-text-3)' }}>
            {zh ? '配置文件：' : 'Config file: '}
            <code>{data?.path ?? '~/.ihub/ihub.yaml'}</code>
          </p>
        </div>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
            style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
          >
            {zh ? '返回信息墙' : 'Back to Wall'}
          </button>
        )}
      </div>

      {toast && (
        <div
          className="px-3 py-2 rounded-md text-xs border"
          style={{ background: 'var(--ink-ok-quiet)', borderColor: 'var(--ink-ok)', color: 'var(--ink-ok-text)' }}
        >
          {toast}
        </div>
      )}

      {/* Language & Appearance */}
      <section
        className="rounded-lg p-4 border space-y-4"
        style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)' }}
      >
        <h2 className="text-sm font-semibold">{zh ? '语言与外观（5 套皮肤 × 深浅色）' : 'Language & Appearance (5 Skins × Light/Dark)'}</h2>

        <div className="space-y-1.5">
          <div className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
            {zh ? '界面语言' : 'Interface Language'}
          </div>
          <div className="flex gap-2">
            {LANGUAGES.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => void handleLang(item.id)}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{
                  background: lang === item.id ? 'var(--ink-accent-strong)' : 'var(--ink-3)',
                  color: lang === item.id ? 'var(--ink-accent-on)' : 'var(--ink-text)',
                  borderColor: lang === item.id ? 'var(--ink-accent)' : 'var(--ink-line)',
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
            {zh ? '亮暗模式' : 'Theme Mode'}
          </div>
          <div className="flex gap-2">
            {(['dark', 'light'] as ThemeMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => void handleTheme(mode)}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{
                  background: activeTheme === mode ? 'var(--ink-accent-strong)' : 'var(--ink-3)',
                  color: activeTheme === mode ? 'var(--ink-accent-on)' : 'var(--ink-text)',
                  borderColor: activeTheme === mode ? 'var(--ink-accent)' : 'var(--ink-line)',
                }}
              >
                {mode === 'dark' ? (zh ? '深色 Dark' : 'Dark') : (zh ? '浅色 Light' : 'Light')}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
            {zh ? '配色皮肤' : 'Color Skin'}
          </div>
          <div className="flex flex-wrap gap-2">
            {SKINS.map((sk) => (
              <button
                key={sk}
                type="button"
                onClick={() => void handleSkin(sk)}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{
                  background: activeSkin === sk ? 'var(--ink-accent-strong)' : 'var(--ink-3)',
                  color: activeSkin === sk ? 'var(--ink-accent-on)' : 'var(--ink-text)',
                  borderColor: activeSkin === sk ? 'var(--ink-accent)' : 'var(--ink-line)',
                }}
              >
                {zh ? SKIN_LABELS[sk].zh : SKIN_LABELS[sk].en}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Launcher & Memory Discipline */}
      <section
        className="rounded-lg p-4 border space-y-3"
        style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)' }}
      >
        <h2 className="text-sm font-semibold">{zh ? '启动器与低内存回收' : 'Launcher & Low-Memory Lifecycle'}</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1 block">
            <span className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
              {zh ? '全局快捷键（重启生效）' : 'Global Hotkey (restart to apply)'}
            </span>
            <input
              value={hotkey}
              onChange={(e) => setHotkey(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-md text-xs border"
              style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
            />
          </label>
          <label className="space-y-1 block">
            <span className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
              {zh ? '启动器空闲自动销毁秒数' : 'Launcher Idle Destroy (seconds)'}
            </span>
            <input
              type="number"
              min={15}
              value={idleSecs}
              onChange={(e) => setIdleSecs(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 rounded-md text-xs border"
              style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
            />
          </label>
        </div>
        <button
          type="button"
          onClick={() => void handleSaveLauncher()}
          className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
          style={{ background: 'var(--ink-accent-strong)', color: 'var(--ink-accent-on)' }}
        >
          {zh ? '保存启动器配置' : 'Save Launcher Config'}
        </button>
      </section>

      {/* Plugins overview + authenticated install / manage */}
      <section
        className="rounded-lg p-4 border space-y-3"
        style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            {zh ? `插件管理（已安装 ${plugins.length} 个）` : `Plugin Management (${plugins.length} installed)`}
          </h2>
        </div>
        <p className="text-xs" style={{ color: 'var(--ink-text-3)' }}>
          {zh
            ? '管理写操作受「管理令牌 + 同源校验」保护。本机页面会自动获取令牌；从手机/远程访问时首次管理需输入令牌（可在本机终端运行 ihub auth token 查看）。'
            : 'Management writes are protected by management token + strict same-origin checks. Local pages bootstrap automatically; remote browsers pair once with the token from `ihub auth token`.'}
        </p>

        <div className="rounded-md border p-3 space-y-2.5" style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)' }}>
          <div className="text-xs font-medium">{zh ? '安装新插件' : 'Install a plugin'}</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input
              value={installSource}
              onChange={(e) => setInstallSource(e.target.value)}
              placeholder={zh ? 'owner/repo、git 地址或本机目录路径' : 'owner/repo, git URL, or local bundle path'}
              aria-label={zh ? '插件来源' : 'Plugin source'}
              className="md:col-span-2 w-full px-2.5 py-1.5 rounded-md text-xs border"
              style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
            />
            <input
              value={installSubdir}
              onChange={(e) => setInstallSubdir(e.target.value)}
              placeholder={zh ? '子目录（可选，monorepo 用）' : 'Subdirectory (optional)'}
              className="w-full px-2.5 py-1.5 rounded-md text-xs border"
              style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-xs cursor-pointer" style={{ color: 'var(--ink-text-2)' }}>
              <input type="checkbox" checked={installForce} onChange={(e) => setInstallForce(e.target.checked)} />
              {zh ? '覆盖已存在的同名插件' : 'Overwrite existing plugin (--force)'}
            </label>
            <button
              type="button"
              disabled={!installSource.trim() || actionBusy}
              onClick={() => {
                setInstallAck(false)
                setConfirmInstallOpen(true)
              }}
              className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--ink-accent-strong)', color: 'var(--ink-accent-on)' }}
            >
              {zh ? '安装…' : 'Install…'}
            </button>
          </div>
          <p className="text-[11px]" style={{ color: 'var(--ink-text-3)' }}>
            {zh
              ? '提示：Git 来源按当前仓库内容安装；纯 Go 源码仓库请先构建，或安装已打包的 Release/构建目录（manifest.json 与二进制位于顶层）。'
              : 'Tip: Git sources are installed from repository contents. For pure-Go source repos, install a built bundle directory (manifest.json + binary at top level).'}
          </p>
        </div>

        {/* Installable catalog from registry.json */}
        <div className="rounded-md border p-3 space-y-2.5" style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)' }}>
          <div className="flex items-center justify-between">
            <div className="text-xs font-medium">
              {zh ? `可安装插件目录（${catalog.length}）` : `Plugin catalog (${catalog.length})`}
            </div>
            <button
              type="button"
              onClick={() => void loadCatalog()}
              disabled={catalogLoading}
              className="text-xs px-2 py-0.5 rounded border cursor-pointer"
              style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text-2)' }}
            >
              {catalogLoading ? (zh ? '刷新中…' : 'Loading…') : (zh ? '刷新目录' : 'Refresh')}
            </button>
          </div>
          {catalog.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {catalog.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-col justify-between rounded-md border p-2.5 gap-2"
                  style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)' }}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium truncate">{c.name}</span>
                      <span style={{ color: 'var(--ink-text-3)' }} className="text-[11px] whitespace-nowrap">
                        {c.builtin
                          ? (zh ? '已内置' : 'Built-in')
                          : c.installed
                            ? (zh ? `已装 v${c.installed_version || c.version}` : `Installed v${c.installed_version || c.version}`)
                            : (zh ? '未安装' : 'Not installed')}
                      </span>
                    </div>
                    <p className="text-[11px] mt-1 leading-snug" style={{ color: 'var(--ink-text-3)' }}>
                      {c.description}
                    </p>
                  </div>
                  {!c.builtin && (
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => openCatalogInstall(c)}
                        disabled={actionBusy}
                        className="px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer border"
                        style={{
                          background: c.installed ? 'var(--ink-3)' : 'var(--ink-accent-strong)',
                          borderColor: c.installed ? 'var(--ink-line)' : 'transparent',
                          color: c.installed ? 'var(--ink-text)' : 'var(--ink-accent-on)',
                        }}
                      >
                        {c.installed ? (zh ? '重装 / 更新' : 'Reinstall / Update') : (zh ? '一键安装' : 'Install')}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {plugins.length > 0 && (
          <div className="space-y-2">
            {plugins.map((p) => (
              <div
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md border text-xs"
                style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)' }}
              >
                <div>
                  <span className="font-medium">{p.name}</span>{' '}
                  <span style={{ color: 'var(--ink-text-3)' }}>
                    ({p.id} v{p.version ?? '0.1.0'} · {p.transport ?? 'unix'})
                  </span>
                  {!p.enabled && (
                    <span className="ml-1.5 text-[11px]" style={{ color: 'var(--ink-warn-text, #b45309)' }}>
                      [{zh ? '已停用' : 'disabled'}]
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {p.inprocess_only ? (
                    <span style={{ color: 'var(--ink-ok-text)' }}>
                      {zh ? '进程内 · 常驻' : 'In-process · Resident'}
                    </span>
                  ) : p.can_inprocess ? (
                    <>
                      <span style={{ color: 'var(--ink-ok-text)' }}>
                        {p.runtime === 'inprocess' ? (zh ? '进程内' : 'In-process') : p.running ? (zh ? '运行中' : 'Running') : (zh ? '空闲' : 'Idle')}
                      </span>
                      <select
                        aria-label={zh ? '运行方式' : 'Runtime mode'}
                        value={p.runtime ?? 'process'}
                        onChange={(e) => void changeRuntime(p.id, e.target.value)}
                        className="ui-input text-[11px] px-2 py-1 h-auto"
                        style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)' }}
                      >
                        <option value="inprocess">{zh ? '进程内 (0 子进程)' : 'In-process (0 proc)'}</option>
                        <option value="process">{zh ? '独立进程 (空闲回收)' : 'Subprocess (auto-reap)'}</option>
                      </select>
                    </>
                  ) : (
                    <span style={{ color: p.running && p.enabled ? 'var(--ink-ok-text)' : 'var(--ink-text-3)' }}>
                      {!p.enabled ? (zh ? '已停用' : 'Disabled') : p.running ? (zh ? '运行中' : 'Running') : (zh ? '休眠 (0 进程)' : 'Idle (0 proc)')}
                    </span>
                  )}
                  {p.has_panel && p.panel_url && p.enabled && (
                    <a href={p.panel_url} target="_blank" rel="noreferrer" style={{ color: 'var(--ink-accent-text)' }}>
                      {zh ? '面板 ↗' : 'Panel ↗'}
                    </a>
                  )}
                  {!p.inprocess_only && (
                    <button
                      type="button"
                      onClick={() => void handleToggleEnabled(p)}
                      disabled={actionBusy}
                      className="px-2 py-1 rounded border cursor-pointer"
                      style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
                    >
                      {p.enabled ? (zh ? '停用' : 'Disable') : (zh ? '启用' : 'Enable')}
                    </button>
                  )}
                  {p.installed_external && (
                    <button
                      type="button"
                      onClick={() => setRemoveTarget(p)}
                      disabled={actionBusy}
                      className="px-2 py-1 rounded border cursor-pointer"
                      style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-danger, #dc2626)' }}
                    >
                      {zh ? '卸载' : 'Remove'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Install confirmation modal */}
      {confirmInstallOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.45)' }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={zh ? '确认安装插件' : 'Confirm plugin installation'}
            className="w-full max-w-md rounded-lg border p-4 space-y-3 shadow-xl"
            style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
          >
            <h3 className="text-sm font-semibold">{zh ? '确认安装第三方插件' : 'Confirm third-party plugin install'}</h3>
            <p className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
              {zh
                ? '安装后插件将在你的账户权限下在本机执行代码并写入其数据目录。请仅安装你信任来源的插件。'
                : 'Installed plugins execute code under your user account and write to their data directory. Only install from sources you trust.'}
            </p>
            <div className="rounded-md border p-2.5 text-xs space-y-1.5" style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)' }}>
              <div className="break-all"><span style={{ color: 'var(--ink-text-3)' }}>{zh ? '来源：' : 'Source: '}</span><code>{installSource.trim()}</code></div>
              <div><span style={{ color: 'var(--ink-text-3)' }}>{zh ? '类型：' : 'Type: '}</span>{sourceKindLabel(installSource)}</div>
              {installSubdir.trim() && <div><span style={{ color: 'var(--ink-text-3)' }}>{zh ? '子目录：' : 'Subdir: '}</span><code>{installSubdir.trim()}</code></div>}
              <div><span style={{ color: 'var(--ink-text-3)' }}>{zh ? '覆盖同名：' : 'Overwrite: '}</span>{installForce ? (zh ? '是' : 'Yes') : (zh ? '否' : 'No')}</div>
            </div>
            <div className="space-y-1">
              <div className="text-[11px]" style={{ color: 'var(--ink-text-3)' }}>{zh ? '安装方式' : 'Install method'}</div>
              <select
                aria-label={zh ? '安装方式' : 'Install method'}
                value={installMode}
                onChange={(e) => setInstallMode(e.target.value as 'auto' | 'release' | 'git')}
                className="w-full px-2 py-1.5 rounded-md text-xs border"
                style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
              >
                <option value="auto">{zh ? '自动：优先预编译 Release 包，无则克隆源码' : 'Auto: prebuilt Release bundle first, git fallback'}</option>
                <option value="release">{zh ? '仅预编译 Release 包（下载二进制，不克隆源码）' : 'Prebuilt Release bundle only (binary)'}</option>
                <option value="git">{zh ? '仅克隆 Git 源码仓库' : 'Git clone source only'}</option>
              </select>
            </div>
            <label className="flex items-start gap-2 text-xs cursor-pointer" style={{ color: 'var(--ink-text)' }}>
              <input type="checkbox" checked={installAck} onChange={(e) => setInstallAck(e.target.checked)} className="mt-0.5" />
              <span>{zh ? '我确认该来源可信，授权在本机安装并允许其运行' : 'I trust this source and authorize installing and running it on this machine'}</span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmInstallOpen(false)}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={!installAck || actionBusy}
                onClick={() => void handleConfirmInstall()}
                className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--ink-accent-strong)', color: 'var(--ink-accent-on)' }}
              >
                {actionBusy ? (zh ? '安装中…' : 'Installing…') : (zh ? '确认安装' : 'Confirm & Install')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remove confirmation modal */}
      {removeTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.45)' }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={zh ? '确认卸载插件' : 'Confirm plugin removal'}
            className="w-full max-w-sm rounded-lg border p-4 space-y-3 shadow-xl"
            style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
          >
            <h3 className="text-sm font-semibold">{zh ? `卸载插件 ${removeTarget.name}？` : `Remove ${removeTarget.name}?`}</h3>
            <p className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
              {zh
                ? '将停止该插件进程并删除其安装目录（不会删除 data/ 下的用户数据）。'
                : 'Stops the plugin process and removes its installed directory (user data in data/ is kept).'}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRemoveTarget(null)}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleConfirmRemove()}
                className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer"
                style={{ background: 'var(--ink-accent-strong)', color: 'var(--ink-accent-on)' }}
              >
                {zh ? '确认卸载' : 'Confirm Remove'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remote management token pairing modal */}
      {tokenModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.5)' }}>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={zh ? '输入管理令牌' : 'Enter management token'}
            className="w-full max-w-md rounded-lg border p-4 space-y-3 shadow-xl"
            style={{ background: 'var(--ink-2)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
          >
            <h3 className="text-sm font-semibold">{zh ? '远程管理需要管理令牌' : 'Management token required'}</h3>
            <p className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
              {zh
                ? '当前设备不是本机回环访问，无法自动获取令牌。请在宿主电脑终端运行 ihub auth token 查看并粘贴到下方（仅保存在本次浏览器标签会话中）。'
                : 'This device is not on loopback and cannot bootstrap automatically. Run `ihub auth token` on the host machine and paste it below (kept only in this tab session).'}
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
              className="w-full px-2.5 py-2 rounded-md text-xs border font-mono"
              style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setTokenModalOpen(false)
                  retryAfterTokenRef.current = null
                }}
                className="px-3 py-1.5 rounded-md text-xs border cursor-pointer"
                style={{ background: 'var(--ink-3)', borderColor: 'var(--ink-line)', color: 'var(--ink-text)' }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                disabled={!tokenInput.trim() || actionBusy}
                onClick={() => void submitManagementToken()}
                className="px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--ink-accent-strong)', color: 'var(--ink-accent-on)' }}
              >
                {zh ? '确认并继续' : 'Continue'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
