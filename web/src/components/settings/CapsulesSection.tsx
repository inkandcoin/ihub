import { useCallback, useEffect, useRef, useState } from 'react'
import {
  capsules as capsuleApi,
  settings as settingsApi,
  type CapsuleMarketEntry,
  type CapsuleUpdateStatus,
  type VaultCapsule,
  type VaultCapsules,
} from '../../api'
import { Icon } from '../icons/Icon'
import { ToolIcon } from '../icons/ToolIcon'

type Props = {
  zh: boolean
  notify: (msg: string, tone?: 'ok' | 'error') => void
  runMgmt: (fn: () => Promise<void>) => Promise<void>
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** File -> base64 (chunked so large HTML files don't overflow call stack). */
function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

const EMPTY_META = { title: '', icon: '', description: '', order: '' }

export default function CapsulesSection({ zh, notify, runMgmt }: Props) {
  const [lib, setLib] = useState<VaultCapsules | null>(null)
  const [market, setMarket] = useState<CapsuleMarketEntry[] | null>(null)
  const [marketError, setMarketError] = useState('')
  const [updates, setUpdates] = useState<Record<string, CapsuleUpdateStatus>>({})
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')

  const fileRef = useRef<HTMLInputElement | null>(null)
  const [replaceExisting, setReplaceExisting] = useState(false)
  const [address, setAddress] = useState('')

  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState(EMPTY_META)
  const [upgrading, setUpgrading] = useState<string | null>(null)
  const [upgradeAddr, setUpgradeAddr] = useState('')
  const upgradeFileRef = useRef<HTMLInputElement | null>(null)
  const [confirming, setConfirming] = useState<{ relpath: string; kind: 'delete' | 'restore' } | null>(null)
  const [removeData, setRemoveData] = useState(false)

  const [editingDir, setEditingDir] = useState(false)
  const [dirDraft, setDirDraft] = useState('')
  const [hostsDraft, setHostsDraft] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    try {
      setLib(await capsuleApi.list())
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [notify, zh])

  const loadMarket = useCallback(async () => {
    try {
      setMarketError('')
      const res = await capsuleApi.market()
      setMarket(res.capsules ?? [])
    } catch (err) {
      setMarket([])
      setMarketError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void loadList()
  }, [loadList])
  useEffect(() => {
    void loadMarket()
  }, [loadMarket])

  const wrap = (fn: () => Promise<void>) =>
    runMgmt(async () => {
      setBusy(true)
      try {
        await fn()
      } finally {
        setBusy(false)
      }
    })

  const libraryEnabled = lib?.capsules_enabled !== false

  const toggleLibrary = (next: boolean) =>
    wrap(async () => {
      await settingsApi.set('capsules_enabled', next)
      await loadList()
      notify(next ? (zh ? '已启用胶囊库' : 'Capsule library enabled') : zh ? '已停用胶囊库（文件保留在磁盘中）' : 'Capsule library disabled (files kept on disk)')
    })

  const createDefaultDir = () =>
    wrap(async () => {
      const res = await capsuleApi.ensure('')
      await loadList()
      notify(zh ? `已准备胶囊库目录：${res.capsules_dir}` : `Capsule library ready: ${res.capsules_dir}`)
    })

  const saveDir = () =>
    wrap(async () => {
      await settingsApi.set('capsules_dir', dirDraft.trim())
      setEditingDir(false)
      await loadList()
      notify(
        zh
          ? '目录配置已写入 ihub.yaml（若目录与当前不同，重启 ihub 后生效）'
          : 'Library directory saved to ihub.yaml (restart ihub if the path changed)',
      )
    })

  const useDefaultDir = () =>
    wrap(async () => {
      await settingsApi.set('capsules_dir', '')
      setEditingDir(false)
      await loadList()
      notify(zh ? '已恢复默认目录设置（重启 ihub 后切换当前库路径）' : 'Reset to default directory (restart ihub to switch active path)')
    })

  const openFolder = () =>
    wrap(async () => {
      await capsuleApi.openFolder()
    })

  const importFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return
    const files = Array.from(fileList)
    await wrap(async () => {
      let count = 0
      for (const file of files) {
        if (lib && file.size > lib.max_bytes) {
          notify(`${file.name}: ${zh ? '超过 32 MiB 大小限制' : 'exceeds 32 MiB limit'}`, 'error')
          continue
        }
        const res = await capsuleApi.importCapsule({
          filename: file.name,
          content_base64: toBase64(await file.arrayBuffer()),
          replace: replaceExisting,
        })
        if (!res.unchanged) count++
      }
      await loadList()
      if (fileRef.current) fileRef.current.value = ''
      notify(
        zh
          ? `已导入 ${count} 个文件${count < files.length ? '（相同内容已跳过）' : ''}`
          : `Imported ${count} file(s)${count < files.length ? ' (identical skipped)' : ''}`,
      )
    })
  }

  const importAddress = () => {
    const raw = address.trim()
    if (!raw) return
    wrap(async () => {
      const isWeb = /^https?:\/\//i.test(raw)
      const payload = isWeb ? { source_url: raw } : { path: raw }
      const res = await capsuleApi.importCapsule({ ...payload, replace: replaceExisting })
      setAddress('')
      await loadList()
      notify(
        res.unchanged
          ? (zh ? '文件已在胶囊库中，无需重复复制' : 'File is already in the capsule library')
          : (zh ? `已导入 ${res.relpath}` : `Imported ${res.relpath}`),
      )
    })
  }

  const startEdit = (c: VaultCapsule) => {
    setConfirming(null)
    setEditing(c.relpath)
    const meta = c.meta ?? {}
    setDraft({
      title: meta.title ?? '',
      icon: meta.icon ?? '',
      description: meta.description ?? '',
      order: typeof meta.order === 'number' ? String(meta.order) : '',
    })
  }

  const saveMeta = (c: VaultCapsule) => {
    const orderText = draft.order.trim()
    const order = orderText === '' ? null : Number(orderText)
    if (order !== null && (!Number.isInteger(order) || Number.isNaN(order))) {
      notify(zh ? '排序值必须为整数' : 'Order must be an integer', 'error')
      return
    }
    wrap(async () => {
      await capsuleApi.setMeta({
        relpath: c.relpath,
        title: draft.title.trim() || null,
        icon: draft.icon.trim() || null,
        description: draft.description.trim() || null,
        order,
      })
      setEditing(null)
      await loadList()
      notify(zh ? '已保存胶囊显示信息' : 'Capsule details saved')
    })
  }

  const resetMeta = (c: VaultCapsule) =>
    wrap(async () => {
      await capsuleApi.setMeta({ relpath: c.relpath, reset: true })
      setEditing(null)
      await loadList()
      notify(zh ? '已恢复自动抓取的标题与图标' : 'Restored scraped title and icon')
    })

  const toggleItem = (c: VaultCapsule) => {
    const next = c.enabled === false
    wrap(async () => {
      await capsuleApi.toggle({ relpath: c.relpath, enabled: next })
      await loadList()
      notify(next ? zh ? `已启用「${c.title || c.name}」` : `Enabled ${c.title || c.name}` : zh ? `已停用「${c.title || c.name}」（从启动器隐藏）` : `Disabled ${c.title || c.name} (hidden from launcher)`)
    })
  }

  const doDelete = (c: VaultCapsule) =>
    wrap(async () => {
      await capsuleApi.remove({ relpath: c.relpath, remove_data: removeData })
      setConfirming(null)
      setEditing(null)
      setRemoveData(false)
      await loadList()
      notify(zh ? `已删除「${c.title || c.name}」` : `Deleted ${c.title || c.name}`)
    })

  const doRestore = (c: VaultCapsule) =>
    wrap(async () => {
      await capsuleApi.restoreBackup(c.relpath)
      setConfirming(null)
      await loadList()
      notify(zh ? `已从最近 .bak 备份恢复「${c.title || c.name}」` : `Restored ${c.title || c.name} from latest .bak backup`)
    })

  const doUpgradeFile = (c: VaultCapsule, fileList: FileList | null) => {
    const file = fileList?.[0]
    if (!file) return
    void wrap(async () => {
      if (lib && file.size > lib.max_bytes) {
        notify(`${file.name}: ${zh ? '超过 32 MiB 大小限制' : 'exceeds 32 MiB limit'}`, 'error')
        return
      }
      await capsuleApi.upgradeCapsule({
        relpath: c.relpath,
        content_base64: toBase64(await file.arrayBuffer()),
      })
      if (upgradeFileRef.current) upgradeFileRef.current.value = ''
      setUpgrading(null)
      setUpgradeAddr('')
      await loadList()
      notify(
        zh
          ? `已安全升级「${c.title || c.name}」（data/ 数据保持不动，旧版已存至 .bak）`
          : `Upgraded ${c.title || c.name} safely (data/ untouched; previous version backed up to .bak)`,
      )
    })
  }

  const doUpgradeAddr = (c: VaultCapsule) => {
    const raw = upgradeAddr.trim()
    if (!raw) return
    void wrap(async () => {
      const isWeb = /^https?:\/\//i.test(raw)
      await capsuleApi.upgradeCapsule({
        relpath: c.relpath,
        ...(isWeb ? { source_url: raw } : { path: raw }),
      })
      setUpgrading(null)
      setUpgradeAddr('')
      await loadList()
      notify(
        zh
          ? `已安全升级「${c.title || c.name}」（data/ 数据保持不动，旧版已存至 .bak）`
          : `Upgraded ${c.title || c.name} safely (data/ untouched; previous version backed up to .bak)`,
      )
    })
  }

  const doMarketInstall = (entry: CapsuleMarketEntry) =>
    wrap(async () => {
      const res = await capsuleApi.installFromMarket({
        id: entry.id,
        repo: entry.repo,
        asset: entry.asset,
        ref: entry.ref,
      })
      await Promise.all([loadList(), loadMarket()])
      const label = (zh && entry.name_zh) || entry.name
      notify(
        res.result.upgraded
          ? (zh ? `已安全升级「${label}」至 ${res.result.version}` : `Upgraded ${label} to ${res.result.version}`)
          : (zh ? `已安装胶囊「${label}」（${res.result.version}）` : `Installed capsule ${label} (${res.result.version})`),
      )
    })

  const doCheckUpdates = () =>
    wrap(async () => {
      const res = await capsuleApi.checkUpdates()
      const map = res.updates ?? {}
      setUpdates(map)
      const count = Object.values(map).filter((u) => u.has_update).length
      notify(
        count > 0
          ? (zh ? `发现 ${count} 个胶囊有新版本可升级` : `${count} capsule update(s) available`)
          : (zh ? '已绑定的胶囊均为最新版本' : 'All tracked capsules are up to date'),
      )
    })

  const doRepoUpgrade = (c: VaultCapsule) =>
    wrap(async () => {
      await capsuleApi.upgradeCapsule({ relpath: c.relpath })
      setUpdates((prev) => {
        const next = { ...prev }
        delete next[c.relpath]
        return next
      })
      await Promise.all([loadList(), loadMarket()])
      notify(
        zh
          ? `已从 GitHub Release 安全升级「${c.title || c.name}」（data/ 保持不动）`
          : `Upgraded ${c.title || c.name} from GitHub Release safely (data/ untouched)`,
      )
    })

  const openCapsule = (c: VaultCapsule) => {
    window.open(c.url, '_blank', 'noopener,noreferrer')
  }

  const savedHosts = (lib?.connect_hosts ?? []).join('\n')
  const hostsValue = hostsDraft !== null ? hostsDraft : savedHosts

  const saveHosts = () =>
    wrap(async () => {
      const list = hostsValue
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
      try {
        await settingsApi.set('capsules_connect_hosts', list)
        setHostsDraft(null)
        await loadList()
        notify(zh ? `连接白名单已保存（${list.length} 项），即时生效` : `Connect allowlist saved (${list.length} entries)`)
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error')
      }
    })

  const items = (lib?.capsules ?? []).filter((c) => {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return `${c.title} ${c.name} ${c.relpath} ${c.description}`.toLowerCase().includes(q)
  })

  return (
    <>
      <header className="st-header">
        <div>
          <h2 className="st-header__title">{zh ? '胶囊库' : 'Capsules'}</h2>
          <p className="st-header__desc">
            {zh
              ? '管理单文件 HTML 胶囊：导入、自定义名称与图标、启停、排序与自动备份恢复。目录中放入 .html 也会自动收录。'
              : 'Manage single-file HTML capsules: import, custom title/icon/order, enable/disable, and recovery backups. Dropping .html files into the folder works too.'}
          </p>
        </div>
      </header>

      {/* ── Library card ───────────────────────────────────────── */}
      <section className="st-card" data-section="capsule-library">
        <div className="st-card__head">
          <h3 className="st-card__title">
            <Icon name="folder" size={14} />
            {zh ? '胶囊库目录' : 'Library Folder'}
          </h3>
        </div>

        <div className="st-row">
          <div className="st-row__info">
            <span className="st-row__label">{zh ? '启用用户胶囊库' : 'Enable User Library'}</span>
            <p className="st-row__desc">
              {zh ? '关闭后仅临时不在启动器中展示胶囊，磁盘上的文件不会被删除。' : 'Disabling hides capsules from the launcher without deleting files.'}
            </p>
          </div>
          <div className="st-row__ctrl">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }} className="ui-meta">
              <input
                type="checkbox"
                checked={libraryEnabled}
                disabled={busy}
                onChange={(e) => void toggleLibrary(e.target.checked)}
              />
              {libraryEnabled ? (zh ? '已启用' : 'Enabled') : (zh ? '已停用' : 'Disabled')}
            </label>
          </div>
        </div>

        <div className="st-row st-row--stack">
          {lib === null ? (
            <div className="ui-meta">{zh ? '正在读取胶囊库…' : 'Loading capsule library…'}</div>
          ) : (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <span className={`ui-badge ${libraryEnabled ? 'ui-badge--ok' : ''}`}>
                  {libraryEnabled ? (zh ? `${lib.capsules.length} 个胶囊` : `${lib.capsules.length} capsules`) : (zh ? '库已停用' : 'Disabled')}
                </span>
                <span className="ui-mono" style={{ fontSize: 12, wordBreak: 'break-all' }} title={lib.capsules_dir}>
                  {lib.capsules_dir}
                </span>
                {lib.using_default && <span className="ui-badge">{zh ? '默认目录' : 'Default'}</span>}
              </div>

              {lib.problem === 'missing' && (
                <div className="ui-meta" style={{ color: 'var(--ink-warn, #d99b26)' }}>
                  {zh ? '配置的目录尚不存在，首次导入会自动创建，也可立即创建。' : 'The configured directory does not exist yet; first import creates it.'}
                </div>
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void openFolder()}>
                  <Icon name="folder" size={12} />
                  {zh ? '打开文件夹' : 'Open Folder'}
                </button>
                {lib.problem === 'missing' && (
                  <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void createDefaultDir()}>
                    {zh ? '立即创建目录' : 'Create Directory'}
                  </button>
                )}
                <button
                  type="button"
                  className="ui-btn ui-btn--sm"
                  disabled={busy}
                  onClick={() => {
                    setDirDraft(lib.capsules_dir)
                    setEditingDir((v) => !v)
                  }}
                >
                  {zh ? '修改目录…' : 'Change Path…'}
                </button>
                {!lib.using_default && (
                  <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={busy} onClick={() => void useDefaultDir()}>
                    {zh ? '恢复默认目录' : 'Use Default'}
                  </button>
                )}
                <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={busy} onClick={() => void loadList()}>
                  <Icon name="refresh" size={12} />
                  {zh ? '重新扫描' : 'Rescan'}
                </button>
              </div>

              {editingDir && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  <input
                    type="text"
                    className="ui-input ui-mono"
                    style={{ flex: 1, minWidth: 240 }}
                    value={dirDraft}
                    onChange={(e) => setDirDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void saveDir()
                    }}
                    placeholder={lib.default_capsules_dir}
                  />
                  <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={busy} onClick={() => void saveDir()}>
                    {zh ? '保存路径' : 'Save Path'}
                  </button>
                  <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setEditingDir(false)}>
                    {zh ? '取消' : 'Cancel'}
                  </button>
                  <div className="ui-meta" style={{ width: '100%' }}>
                    {zh ? '路径会写入 ihub.yaml 的 capsules.dir；切换实际生效库目录需重启 ihub。' : 'Writes capsules.dir in ihub.yaml. Restart ihub to switch active library root.'}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="st-row st-row--stack">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <input
              ref={fileRef}
              type="file"
              accept=".html,.htm,text/html"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => void importFiles(e.target.files)}
            />
            <button
              type="button"
              className="ui-btn ui-btn--sm ui-btn--primary"
              disabled={busy || !libraryEnabled}
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="plus" size={12} />
              {zh ? '导入 HTML 文件' : 'Import HTML File'}
            </button>
            <label className="ui-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={replaceExisting}
                onChange={(e) => setReplaceExisting(e.target.checked)}
              />
              {zh ? '同名时覆盖并生成 .bak 备份' : 'Overwrite same name (keep .bak backup)'}
            </label>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <input
              type="text"
              className="ui-input ui-mono"
              style={{ flex: 1, minWidth: 240 }}
              placeholder={zh ? '粘贴 https:// 下载地址或本机 .html 文件路径' : 'Paste https:// URL or local .html file path'}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void importAddress()
              }}
            />
            <button
              type="button"
              className="ui-btn ui-btn--sm"
              disabled={busy || !address.trim() || !libraryEnabled}
              onClick={() => void importAddress()}
            >
              {zh ? '从地址导入' : 'Import'}
            </button>
          </div>
          <div className="ui-meta">
            {zh
              ? '未勾选覆盖时，同名文件自动命名为 name-2.html；已在库中的本地文件不会被重复复制。'
              : 'Without overwrite, name collisions become name-2.html. Local files already inside the library are never copied onto themselves.'}
          </div>
        </div>
      </section>

      {/* ── Capsule market card ────────────────────────────────── */}
      <section className="st-card" data-section="capsule-market">
        <div className="st-card__head" style={{ justifyContent: 'space-between' }}>
          <h3 className="st-card__title">
            <Icon name="capsule" size={14} />
            {zh ? '胶囊市场（GitHub Release）' : 'Capsule Market (GitHub Releases)'}
          </h3>
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={busy} onClick={() => void loadMarket()}>
            <Icon name="refresh" size={12} />
            {zh ? '刷新市场' : 'Refresh'}
          </button>
        </div>
        {market === null ? (
          <div className="st-row"><span className="ui-meta">{zh ? '正在加载胶囊市场…' : 'Loading capsule catalog…'}</span></div>
        ) : marketError ? (
          <div className="st-row"><span className="ui-meta">{zh ? `读取市场失败：${marketError}` : `Catalog unavailable: ${marketError}`}</span></div>
        ) : market.length === 0 ? (
          <div className="st-row"><span className="ui-meta">{zh ? '市场索引中暂无胶囊条目。' : 'No capsules in the marketplace registry yet.'}</span></div>
        ) : (
          market.map((m) => {
            const label = (zh && m.name_zh) || m.name
            const desc = (zh && m.description_zh) || m.description || ''
            const locked = m.installed && m.storage === 'self-contained'
            return (
              <div key={m.id} className="st-row">
                <div className="st-row__info">
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <span className="st-row__label">{label}</span>
                    <span className="ui-mono ui-meta" style={{ fontSize: 11 }}>{m.repo}</span>
                    {m.installed && (
                      <span className="ui-badge ui-badge--ok">
                        {zh ? '已安装' : 'Installed'}{m.installed_version ? ` · ${m.installed_version}` : ''}
                      </span>
                    )}
                  </div>
                  {desc && <p className="st-row__desc">{desc}</p>}
                </div>
                <div className="st-row__ctrl">
                  <button
                    type="button"
                    className={`ui-btn ui-btn--sm${m.installed ? '' : ' ui-btn--primary'}`}
                    disabled={busy || !libraryEnabled || locked}
                    onClick={() => void doMarketInstall(m)}
                  >
                    {locked ? (zh ? '已锁定' : 'Locked') : m.installed ? (zh ? '检查/升级' : 'Upgrade') : (zh ? '一键安装' : 'Install')}
                  </button>
                </div>
              </div>
            )
          })
        )}
      </section>

      {/* ── Capsule list card ──────────────────────────────────── */}
      <section className="st-card" data-section="capsule-list">
        <div className="st-card__head" style={{ justifyContent: 'space-between' }}>
          <h3 className="st-card__title">
            <Icon name="capsule" size={14} />
            {zh ? `胶囊列表（${items.length}）` : `Capsule List (${items.length})`}
          </h3>
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={busy} onClick={() => void doCheckUpdates()}>
            <Icon name="refresh" size={12} />
            {zh ? '检查更新' : 'Check Updates'}
          </button>
        </div>

        <div className="st-row st-row--stack" style={{ paddingBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="text"
              className="ui-input"
              style={{ flex: 1 }}
              placeholder={zh ? '按名称、路径或描述筛选…' : 'Filter by title, path, or description…'}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="ui-meta">
            {zh
              ? '提示：每次覆盖写入会自动保留最近一份 .bak 恢复副本，可在此一键恢复。自定义信息保存在 state/capsules.json。'
              : 'Each overwrite keeps one latest .bak recovery copy, restorable here. Custom details are stored in state/capsules.json.'}
          </div>
        </div>

        {items.length === 0 ? (
          <div className="st-row">
            <span className="ui-meta">
              {query.trim()
                ? (zh ? '没有匹配的胶囊' : 'No matching capsules')
                : (zh ? '胶囊库为空，点击上方「导入 HTML 文件」开始添加。' : 'Library is empty. Click Import HTML File above to get started.')}
            </span>
          </div>
        ) : (
          items.map((c) => {
            const isDisabled = c.enabled === false
            const isEditing = editing === c.relpath
            const isUpgrading = upgrading === c.relpath
            const isSelfContained = c.storage === 'self-contained'
            const hasMeta = !!c.meta && Object.keys(c.meta).length > 0
            const confirm = confirming?.relpath === c.relpath ? confirming.kind : null
            const folderCapsule = c.relpath.includes('/')
            return (
              <div
                key={c.relpath}
                className="st-row st-row--stack"
                data-capsule-row={c.relpath}
                style={{ opacity: isDisabled ? 0.62 : 1 }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ width: 32, height: 32, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <ToolIcon icon={c.icon || 'capsule'} fallback="capsule" size={20} />
                  </div>
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink-text)' }}>{c.title || c.name}</span>
                      <span className="ui-mono ui-meta" style={{ fontSize: 11 }}>{c.relpath}</span>
                      {isSelfContained ? (
                        <span
                          className="ui-badge ui-badge--warn"
                          title={
                            zh
                              ? '数据保存在 HTML 本体中（如 TiddlyWiki），已锁定禁止直接覆盖升级以免丢失数据'
                              : 'User data is embedded inside this HTML file (e.g. TiddlyWiki); direct overwrite upgrade is locked to prevent data loss'
                          }
                        >
                          {zh ? '文档内嵌数据 · 锁定升级' : 'Self-contained · Locked'}
                        </span>
                      ) : (
                        <span
                          className="ui-badge"
                          title={
                            zh
                              ? '程序与 data/ 数据分离，可安全一键升级 HTML 程序'
                              : 'Code and data/ are separated; safe for in-place HTML upgrade'
                          }
                        >
                          {zh ? '程序/数据分离' : 'Separated'}
                        </span>
                      )}
                      {c.version && <span className="ui-badge ui-mono">{c.version}</span>}
                      {isDisabled && <span className="ui-badge ui-badge--warn">{zh ? '已停用' : 'Disabled'}</span>}
                      {hasMeta && <span className="ui-badge">{zh ? '自定义' : 'Custom'}</span>}
                      {c.has_backup && <span className="ui-badge ui-badge--ok">{zh ? '有备份' : 'Backup'}</span>}
                    </div>
                    {c.description && (
                      <div className="ui-meta" style={{ marginTop: 2 }} title={c.description}>{c.description}</div>
                    )}
                    <div className="ui-meta ui-mono" style={{ marginTop: 2, fontSize: 11, wordBreak: 'break-all' }}>
                      {sizeLabel(c.bytes)} · {c.url}{c.has_data ? (zh ? ' · 含数据目录' : ' · has data/') : ''}{c.repo ? ` · ${c.repo}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    {!isDisabled && (
                      <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={busy} onClick={() => openCapsule(c)}>
                        <Icon name="external" size={11} />
                        {zh ? '打开' : 'Open'}
                      </button>
                    )}
                    {!isSelfContained && c.repo && updates[c.relpath]?.has_update && (
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--primary"
                        disabled={busy}
                        onClick={() => void doRepoUpgrade(c)}
                      >
                        {zh ? `升级到 ${updates[c.relpath].latest_version}` : `Update to ${updates[c.relpath].latest_version}`}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm"
                      disabled={busy || isSelfContained}
                      title={
                        isSelfContained
                          ? (zh
                              ? '数据内嵌在 HTML 本体中，禁止直接覆盖升级；请在应用内导出或使用自带升级器'
                              : 'Locked: user data is embedded inside the HTML file; export or use its built-in upgrader')
                          : (zh ? '仅替换程序 HTML，保留 data/ 数据与 .bak 备份' : 'Replace HTML program only while keeping data/ and .bak backup')
                      }
                      onClick={() => {
                        setEditing(null)
                        setConfirming(null)
                        setUpgradeAddr('')
                        setUpgrading(isUpgrading ? null : c.relpath)
                      }}
                    >
                      {isSelfContained ? (zh ? '已锁定' : 'Locked') : (zh ? '升级程序' : 'Upgrade')}
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm"
                      disabled={busy}
                      onClick={() => {
                        setUpgrading(null)
                        if (isEditing) setEditing(null)
                        else startEdit(c)
                      }}
                    >
                      {zh ? '编辑' : 'Edit'}
                    </button>
                    <button type="button" className="ui-btn ui-btn--sm" disabled={busy} onClick={() => void toggleItem(c)}>
                      {isDisabled ? (zh ? '启用' : 'Enable') : (zh ? '停用' : 'Disable')}
                    </button>
                    {c.has_backup && (
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--ghost"
                        disabled={busy}
                        onClick={() => setConfirming({ relpath: c.relpath, kind: 'restore' })}
                      >
                        {zh ? '恢复备份' : 'Restore Backup'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      disabled={busy}
                      onClick={() => {
                        setEditing(null)
                        setRemoveData(false)
                        setConfirming({ relpath: c.relpath, kind: 'delete' })
                      }}
                    >
                      <Icon name="trash" size={11} />
                    </button>
                  </div>
                </div>

                {isUpgrading && !isSelfContained && (
                  <div style={{ borderTop: '1px solid var(--ink-line)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }} data-capsule-upgrade={c.relpath}>
                    <div className="ui-meta">
                      {zh
                        ? '安全升级：仅替换此胶囊的程序 HTML 文件，自动把当前版本存为 .bak，绝不触碰 data/ 数据目录。'
                        : 'Safe upgrade: replaces only this capsule’s HTML file, saves the current version to .bak, and never touches data/.'}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                      <input
                        ref={upgradeFileRef}
                        type="file"
                        accept=".html,.htm,text/html"
                        style={{ display: 'none' }}
                        onChange={(e) => doUpgradeFile(c, e.target.files)}
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm ui-btn--primary"
                        disabled={busy}
                        onClick={() => upgradeFileRef.current?.click()}
                      >
                        {zh ? '选择新版 HTML…' : 'Choose New HTML…'}
                      </button>
                      <input
                        type="text"
                        className="ui-input ui-mono"
                        style={{ flex: 1, minWidth: 220 }}
                        placeholder={zh ? '或粘贴新版 https:// 链接 / 本机路径' : 'Or paste new https:// URL or local path'}
                        value={upgradeAddr}
                        onChange={(e) => setUpgradeAddr(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') doUpgradeAddr(c)
                        }}
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn--sm"
                        disabled={busy || !upgradeAddr.trim()}
                        onClick={() => doUpgradeAddr(c)}
                      >
                        {zh ? '确认升级' : 'Apply'}
                      </button>
                      <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setUpgrading(null)}>
                        {zh ? '取消' : 'Cancel'}
                      </button>
                    </div>
                  </div>
                )}

                {isEditing && (
                  <div style={{ borderTop: '1px solid var(--ink-line)', paddingTop: 12 }} data-capsule-editor={c.relpath}>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }} className="ui-meta">
                        {zh ? '显示名称（留空用页面标题）' : 'Display title (empty = page title)'}
                        <input className="ui-input" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }} className="ui-meta">
                        {zh ? '图标（emoji / https:// / data:image/）' : 'Icon (emoji / https:// / data:image/)'}
                        <input
                          className="ui-input"
                          placeholder="📚"
                          value={draft.icon}
                          onChange={(e) => setDraft({ ...draft, icon: e.target.value })}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }} className="ui-meta">
                        {zh ? '描述说明' : 'Description'}
                        <input
                          className="ui-input"
                          value={draft.description}
                          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }} className="ui-meta">
                        {zh ? '排序（数字越小越靠前）' : 'Order (lower = earlier)'}
                        <input
                          className="ui-input ui-mono"
                          inputMode="numeric"
                          value={draft.order}
                          onChange={(e) => setDraft({ ...draft, order: e.target.value })}
                        />
                      </label>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10, alignItems: 'center' }}>
                      <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={busy} onClick={() => void saveMeta(c)}>
                        {zh ? '保存' : 'Save'}
                      </button>
                      <button type="button" className="ui-btn ui-btn--sm" onClick={() => setEditing(null)}>
                        {zh ? '取消' : 'Cancel'}
                      </button>
                      {hasMeta && (
                        <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" disabled={busy} onClick={() => void resetMeta(c)}>
                          {zh ? '重置为自动抓取' : 'Reset to Scraped'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {confirm === 'restore' && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', borderTop: '1px solid var(--ink-line)', paddingTop: 10 }}>
                    <span className="ui-meta">
                      {zh
                        ? '确认用最近一份 .bak 恢复此胶囊？当前版本会先被保存为新的 .bak，可再次恢复撤销。'
                        : 'Restore latest .bak over this file? Current bytes become the new .bak so you can undo.'}
                    </span>
                    <button type="button" className="ui-btn ui-btn--sm ui-btn--primary" disabled={busy} onClick={() => void doRestore(c)}>
                      {zh ? '确认恢复' : 'Confirm Restore'}
                    </button>
                    <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setConfirming(null)}>
                      {zh ? '取消' : 'Cancel'}
                    </button>
                  </div>
                )}

                {confirm === 'delete' && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', borderTop: '1px solid var(--ink-line)', paddingTop: 10 }}>
                    {folderCapsule && (
                      <label className="ui-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <input type="checkbox" checked={removeData} onChange={(e) => setRemoveData(e.target.checked)} />
                        {zh ? '同时删除该目录下的 data/ 数据文件夹' : 'Also delete its data/ folder'}
                      </label>
                    )}
                    <span className="ui-meta">
                      {zh ? '确认删除该胶囊文件？此操作不可撤销。' : 'Delete this capsule file? This cannot be undone.'}
                    </span>
                    <button type="button" className="ui-btn ui-btn--sm ui-btn--danger" disabled={busy} onClick={() => void doDelete(c)}>
                      {zh ? '确认删除' : 'Confirm Delete'}
                    </button>
                    <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={() => setConfirming(null)}>
                      {zh ? '取消' : 'Cancel'}
                    </button>
                  </div>
                )}
              </div>
            )
          })
        )}
      </section>

      {/* ── Connect-src allowlist card ─────────────────────────── */}
      <section className="st-card" data-section="capsule-connect-hosts">
        <div className="st-card__head">
          <h3 className="st-card__title">
            <Icon name="globe" size={14} />
            {zh ? '网络连接白名单（connect-src）' : 'Network Connect Allowlist (connect-src)'}
          </h3>
        </div>
        <div className="st-row st-row--stack">
          <div className="st-row__info">
            <span className="st-row__label">{zh ? '允许胶囊请求的本机 / 局域网地址' : 'Allowed HTTP endpoints for capsule fetch'}</span>
            <p className="st-row__desc">
              {zh
                ? '每行一个精确的 host:port（例如 Ollama 的 127.0.0.1:11434）。不带协议、通配符或端口范围；写入 ihub.yaml 后立即生效。'
                : 'One exact host:port per line (e.g. Ollama at 127.0.0.1:11434). No scheme, wildcards, or port ranges. Applies immediately.'}
            </p>
          </div>
          <textarea
            className="ui-input ui-mono"
            rows={3}
            style={{ width: '100%', resize: 'vertical' }}
            placeholder="127.0.0.1:11434"
            value={hostsValue}
            onChange={(e) => setHostsDraft(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="ui-btn ui-btn--sm ui-btn--primary"
              disabled={busy || hostsDraft === null}
              onClick={() => void saveHosts()}
            >
              {zh ? '保存白名单' : 'Save Allowlist'}
            </button>
            {hostsDraft !== null && (
              <button type="button" className="ui-btn ui-btn--sm" onClick={() => setHostsDraft(null)}>
                {zh ? '取消修改' : 'Discard'}
              </button>
            )}
          </div>
        </div>
      </section>
    </>
  )
}
