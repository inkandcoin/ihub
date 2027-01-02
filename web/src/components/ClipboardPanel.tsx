import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  clipboardApi,
  type ClipboardItem,
  type ClipboardKind,
  type ClipboardStatus,
} from '../api'
import { apiUrl } from '../backendUrl'
import { useI18n } from '../i18n'
import { Icon } from './icons/Icon'

type FilterKind = 'all' | 'pinned' | ClipboardKind

interface ClipboardPanelProps {
  /** Compact mode when hosted inside the floating Launcher NSPanel */
  compact?: boolean
  /** Optional back callback (e.g. Esc returning to Launcher search) */
  onBack?: () => void
  /** Called right after an item is pasted/copied in Launcher mode */
  onPasted?: () => void
}

function formatRelativeTime(unixSec: number, zh: boolean): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec)
  if (diff < 60) return zh ? '刚刚' : 'just now'
  if (diff < 3600) {
    const m = Math.floor(diff / 60)
    return zh ? `${m} 分钟前` : `${m}m ago`
  }
  if (diff < 86400) {
    const h = Math.floor(diff / 3600)
    return zh ? `${h} 小时前` : `${h}h ago`
  }
  const d = Math.floor(diff / 86400)
  return zh ? `${d} 天前` : `${d}d ago`
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function tryPrettyJson(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return null
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return null
  }
}

export default function ClipboardPanel({ compact = false, onBack, onPasted }: ClipboardPanelProps) {
  const { t, lang } = useI18n()
  const zh = lang === 'zh-CN'

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterKind>('all')
  const [items, setItems] = useState<ClipboardItem[]>([])
  const [status, setStatus] = useState<ClipboardStatus | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [toast, setToast] = useState<string>('')
  const [prettyJson, setPrettyJson] = useState(false)
  const [adding, setAdding] = useState(false)
  const [draftText, setDraftText] = useState('')

  const searchRef = useRef<HTMLInputElement>(null)
  const toastTimer = useRef<number | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 2200)
  }, [])

  const fetchItems = useCallback(async () => {
    try {
      const res = await clipboardApi.list({
        q: query.trim() || undefined,
        kind: filter !== 'all' && filter !== 'pinned' ? filter : undefined,
        pinned: filter === 'pinned',
        limit: 120,
      })
      setItems(res.items ?? [])
      setStatus(res.status ?? null)
      setSelectedId((prev) => {
        if (prev && res.items.some((x) => x.id === prev)) return prev
        return res.items[0]?.id ?? null
      })
    } finally {
      setLoading(false)
    }
  }, [query, filter])

  useEffect(() => {
    void fetchItems()
  }, [fetchItems])

  // Gentle live refresh while the panel is open (1.5s) so newly copied items appear immediately.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) void fetchItems()
    }, 1500)
    return () => window.clearInterval(id)
  }, [fetchItems])

  useEffect(() => {
    searchRef.current?.focus()
  }, [])

  const selected = useMemo(
    () => items.find((it) => it.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  )

  useEffect(() => {
    setPrettyJson(false)
  }, [selected?.id])

  const formattedJson = useMemo(
    () => (selected && selected.kind === 'code' ? tryPrettyJson(selected.content) : null),
    [selected],
  )

  const copyViaBrowserFallback = useCallback(async (item: ClipboardItem) => {
    if (item.kind !== 'image' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(item.content)
        return true
      } catch {
        return false
      }
    }
    return false
  }, [])

  const handlePaste = useCallback(
    async (item: ClipboardItem, autoPaste: boolean) => {
      try {
        const res = await clipboardApi.paste(item.id, autoPaste)
        if (res.ok) {
          if (res.code === 'pasted') {
            showToast(t('clipboard.toast.pasted'))
            onPasted?.()
            return
          }
          if (res.code === 'copied_need_ax') {
            showToast(t('clipboard.toast.copiedNeedAx'))
            return
          }
          showToast(t('clipboard.toast.copied'))
          return
        }
      } catch {
        /* fall through to browser clipboard API for server/web mode */
      }
      if (await copyViaBrowserFallback(item)) {
        showToast(t('clipboard.toast.copied'))
      }
    },
    [copyViaBrowserFallback, onPasted, showToast, t],
  )

  const handleTogglePin = useCallback(
    async (item: ClipboardItem) => {
      await clipboardApi.pin(item.id)
      await fetchItems()
    },
    [fetchItems],
  )

  const handleDelete = useCallback(
    async (item: ClipboardItem) => {
      await clipboardApi.remove(item.id)
      await fetchItems()
    },
    [fetchItems],
  )

  const handleClearUnpinned = useCallback(async () => {
    const res = await clipboardApi.clearUnpinned()
    showToast(t('clipboard.toast.cleared', { count: res.removed }))
    await fetchItems()
  }, [fetchItems, showToast, t])

  const handleAddSubmit = useCallback(async () => {
    const text = draftText.trim()
    if (!text) return
    const res = await clipboardApi.add(text, 'ihub')
    setDraftText('')
    setAdding(false)
    setSelectedId(res.item.id)
    showToast(t('clipboard.toast.saved'))
    await fetchItems()
  }, [draftText, fetchItems, showToast, t])

  const handleRequestAX = useCallback(async () => {
    const res = await clipboardApi.requestAccessibility()
    setStatus(res.status)
  }, [])

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (adding) {
        if (e.key === 'Escape') {
          e.preventDefault()
          setAdding(false)
        }
        return
      }
      if (e.key === 'Escape' && onBack) {
        e.preventDefault()
        onBack()
        return
      }
      if (items.length === 0) return
      const idx = Math.max(0, items.findIndex((it) => it.id === selected?.id))

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        const next = items[Math.min(items.length - 1, idx + 1)]
        if (next) setSelectedId(next.id)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        const prev = items[Math.max(0, idx - 1)]
        if (prev) setSelectedId(prev.id)
      } else if (e.key === 'Enter' && selected && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault()
        void handlePaste(selected, Boolean(status?.supported))
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p' && selected) {
        e.preventDefault()
        void handleTogglePin(selected)
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Backspace' && selected) {
        e.preventDefault()
        void handleDelete(selected)
      } else if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'c' &&
        selected &&
        !window.getSelection()?.toString()
      ) {
        e.preventDefault()
        void handlePaste(selected, false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [adding, handleDelete, handlePaste, handleTogglePin, items, onBack, selected, status?.supported])

  const filters: { id: FilterKind; label: string }[] = [
    { id: 'all', label: t('clipboard.filter.all') },
    { id: 'pinned', label: t('clipboard.filter.pinned') },
    { id: 'text', label: t('clipboard.filter.text') },
    { id: 'url', label: t('clipboard.filter.url') },
    { id: 'code', label: t('clipboard.filter.code') },
    { id: 'color', label: t('clipboard.filter.color') },
    { id: 'image', label: t('clipboard.filter.image') },
  ]

  const kindLabel = (k: ClipboardKind) => t(`clipboard.filter.${k}`)

  const pillBtn =
    'h-7 px-2 rounded-md text-[11px] flex items-center gap-1 border cursor-pointer transition-colors'
  const subtleBtnStyle = {
    borderColor: 'var(--ink-line)',
    background: 'var(--ink-2)',
    color: 'var(--ink-text-2)',
  } as const

  return (
    <div
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ background: compact ? 'var(--ink-0)' : 'var(--ink-1)', color: 'var(--ink-text)' }}
    >
      <div
        className={
          compact
            ? 'h-full w-full flex flex-col overflow-hidden'
            : 'h-full w-full max-w-[980px] mx-auto p-3 sm:p-4 flex flex-col overflow-hidden'
        }
      >
        <div
          className={
            compact
              ? 'flex-1 min-h-0 flex flex-col overflow-hidden'
              : 'flex-1 min-h-0 flex flex-col overflow-hidden rounded-xl border shadow-sm'
          }
          style={
            compact
              ? undefined
              : { background: 'var(--ink-0)', borderColor: 'var(--ink-line)' }
          }
        >
          {/* Header + Search */}
          <header
            className={`shrink-0 border-b ${compact ? 'px-2.5 py-2' : 'px-3 py-2.5'}`}
            style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
          >
            <div className="flex items-center gap-2 flex-wrap">
              {onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  className={pillBtn}
                  style={subtleBtnStyle}
                >
                  <Icon name="chevronLeft" size={13} />
                  <span>{t('clipboard.action.back')}</span>
                </button>
              )}

              <div className="flex items-center gap-1.5 shrink-0 mr-0.5">
                <img
                  src="/plugins/clipboard/icon"
                  alt=""
                  width={18}
                  height={18}
                  className="rounded shrink-0"
                  style={{ display: 'block', width: 18, height: 18 }}
                />
                <span className="font-semibold text-[13px] leading-none">{t('clipboard.title')}</span>
                {status && (
                  <span
                    className="text-[10px] leading-none px-1.5 py-0.5 rounded-full tabular-nums"
                    style={{ background: 'var(--ink-2)', color: 'var(--ink-text-3)' }}
                  >
                    {status.total_items}
                  </span>
                )}
              </div>

              <div
                className="flex-1 min-w-[150px] max-w-[360px] h-7 flex items-center gap-1.5 px-2 rounded-md border"
                style={{ background: 'var(--ink-0)', borderColor: 'var(--ink-line)' }}
              >
                <Icon name="search" size={13} style={{ color: 'var(--ink-text-3)' }} />
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('clipboard.searchPlaceholder')}
                  className="w-full min-w-0 bg-transparent outline-none text-[11.5px]"
                  style={{ color: 'var(--ink-text)' }}
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="cursor-pointer opacity-70 hover:opacity-100 shrink-0"
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1 ml-auto">
                {status?.supported && (
                  <button
                    type="button"
                    onClick={status.ax_trusted ? undefined : () => void handleRequestAX()}
                    title={
                      status.ax_trusted
                        ? t('clipboard.status.axReady')
                        : t('clipboard.status.axPrompt')
                    }
                    className={`${pillBtn} cursor-pointer`}
                    style={{
                      borderColor: status.ax_trusted
                        ? 'var(--ink-line)'
                        : 'var(--ink-warn, #d97706)',
                      background: status.ax_trusted ? 'var(--ink-2)' : 'transparent',
                      color: status.ax_trusted ? 'var(--ink-text-2)' : 'var(--ink-warn, #d97706)',
                    }}
                  >
                    <Icon name="shield" size={12} />
                    <span className="hidden sm:inline">
                      {status.ax_trusted
                        ? t('clipboard.status.axReady')
                        : t('clipboard.status.axPrompt')}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setAdding((v) => !v)}
                  className={pillBtn}
                  style={{
                    borderColor: adding ? 'var(--ink-accent)' : 'var(--ink-line)',
                    background: adding ? 'var(--ink-accent-quiet)' : 'var(--ink-2)',
                    color: adding ? 'var(--ink-accent-text)' : 'var(--ink-text-2)',
                  }}
                >
                  <Icon name="plus" size={13} />
                  <span>{t('clipboard.action.add')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleClearUnpinned()}
                  title={t('clipboard.action.clear')}
                  className={pillBtn}
                  style={{
                    borderColor: 'var(--ink-line)',
                    background: 'transparent',
                    color: 'var(--ink-text-3)',
                  }}
                >
                  <Icon name="broom" size={13} />
                  {!compact && <span className="hidden md:inline">{t('clipboard.action.clear')}</span>}
                </button>

                <span
                  className="hidden lg:inline-flex items-center gap-1 text-[10.5px] ml-1"
                  style={{ color: 'var(--ink-text-3)' }}
                  title={status?.watching ? t('clipboard.status.watching') : t('clipboard.status.manual')}
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{
                      background: status?.watching ? 'var(--ink-accent)' : 'var(--ink-text-3)',
                    }}
                  />
                  {status?.watching ? t('clipboard.status.watching') : t('clipboard.status.manual')}
                </span>
              </div>
            </div>

            {/* Optional quick-add snippet drawer */}
            {adding && (
              <div
                className="mt-2 p-2 rounded-lg border flex flex-col gap-1.5"
                style={{ background: 'var(--ink-0)', borderColor: 'var(--ink-line)' }}
              >
                <textarea
                  rows={2}
                  value={draftText}
                  onChange={(e) => setDraftText(e.target.value)}
                  placeholder={t('clipboard.addPlaceholder')}
                  className="w-full bg-transparent outline-none text-[11.5px] leading-relaxed resize-y font-mono"
                  style={{ color: 'var(--ink-text)' }}
                  autoFocus
                />
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAdding(false)}
                    className="h-6 px-2 rounded text-[11px] cursor-pointer"
                    style={{ color: 'var(--ink-text-3)' }}
                  >
                    {t('clipboard.addCancel')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAddSubmit()}
                    className="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
                    style={{
                      background: 'var(--ink-accent-strong)',
                      color: 'var(--ink-accent-on)',
                    }}
                  >
                    {t('clipboard.addSubmit')}
                  </button>
                </div>
              </div>
            )}
          </header>

          {/* Split-Pane Body */}
          <div className="flex-1 min-h-0 flex overflow-hidden">
            {/* Left: History List */}
            <section
              className="shrink-0 flex flex-col min-h-0 border-r"
              style={{
                width: compact ? '44%' : 'clamp(260px, 34%, 360px)',
                minWidth: compact ? 190 : 240,
                borderColor: 'var(--ink-line)',
                background: 'var(--ink-0)',
              }}
            >
              <div
                className="shrink-0 flex items-center gap-1 px-2 py-1.5 border-b overflow-x-auto"
                style={{ borderColor: 'var(--ink-line)' }}
              >
                {filters.map((f) => {
                  const active = filter === f.id
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setFilter(f.id)}
                      className="shrink-0 px-1.5 py-[3px] rounded-md text-[10.5px] font-medium cursor-pointer transition-colors"
                      style={{
                        background: active ? 'var(--ink-accent-quiet)' : 'transparent',
                        color: active ? 'var(--ink-accent-text)' : 'var(--ink-text-3)',
                        border: `1px solid ${active ? 'var(--ink-accent)' : 'transparent'}`,
                      }}
                    >
                      {f.label}
                    </button>
                  )
                })}
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-1">
                {loading ? (
                  <div className="p-5 text-[11px] text-center" style={{ color: 'var(--ink-text-3)' }}>
                    …
                  </div>
                ) : items.length === 0 ? (
                  <div className="p-5 text-center space-y-1">
                    <div className="text-[11.5px] font-medium" style={{ color: 'var(--ink-text-2)' }}>
                      {query || filter !== 'all'
                        ? t('clipboard.empty.filtered')
                        : t('clipboard.empty.title')}
                    </div>
                    {!query && filter === 'all' && (
                      <p
                        className="text-[10.5px] leading-relaxed"
                        style={{ color: 'var(--ink-text-3)' }}
                      >
                        {t('clipboard.empty.hint')}
                      </p>
                    )}
                  </div>
                ) : (
                  items.map((item) => {
                    const isSelected = selected?.id === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedId(item.id)}
                        onDoubleClick={() => void handlePaste(item, Boolean(status?.supported))}
                        className="w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer border"
                        style={{
                          background: isSelected ? 'var(--ink-accent-quiet)' : 'transparent',
                          borderColor: isSelected ? 'var(--ink-accent)' : 'transparent',
                        }}
                      >
                        <div className="flex items-center gap-2">
                          {item.kind === 'color' ? (
                            <span
                              className="w-5 h-5 rounded border shrink-0"
                              style={{
                                background: item.content.trim(),
                                borderColor: 'var(--ink-line)',
                              }}
                            />
                          ) : item.kind === 'image' && item.image_url ? (
                            <img
                              src={apiUrl(item.image_url)}
                              alt=""
                              className="w-6 h-6 rounded object-cover border shrink-0"
                              style={{ borderColor: 'var(--ink-line)' }}
                            />
                          ) : null}

                          <div className="min-w-0 flex-1">
                            <div
                              className="text-[11.5px] leading-[1.35] line-clamp-1 break-all"
                              style={{
                                color: isSelected ? 'var(--ink-text)' : 'var(--ink-text-2)',
                                fontFamily:
                                  item.kind === 'code' || item.kind === 'color'
                                    ? 'monospace'
                                    : undefined,
                              }}
                            >
                              {item.preview}
                            </div>
                            <div
                              className="mt-[3px] flex items-center gap-1.5 text-[9.5px] leading-none"
                              style={{ color: 'var(--ink-text-3)' }}
                            >
                              {item.pinned && (
                                <Icon
                                  name="pin"
                                  size={9}
                                  style={{ color: 'var(--ink-accent-text)' }}
                                />
                              )}
                              <span
                                className="px-1 py-[1px] rounded"
                                style={{ background: 'var(--ink-2)' }}
                              >
                                {kindLabel(item.kind)}
                              </span>
                              {item.source_app && (
                                <span className="truncate max-w-[80px]">{item.source_app}</span>
                              )}
                              {item.copy_count > 1 && <span>×{item.copy_count}</span>}
                              <span className="ml-auto shrink-0">
                                {formatRelativeTime(item.updated_at, zh)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </button>
                    )
                  })
                )}
              </div>
            </section>

            {/* Right: Rich Preview Pane */}
            <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
              {selected ? (
                <>
                  <div
                    className="shrink-0 px-3 py-1.5 border-b flex items-center gap-2 text-[10.5px]"
                    style={{ borderColor: 'var(--ink-line)', color: 'var(--ink-text-3)' }}
                  >
                    <span
                      className="px-1.5 py-0.5 rounded font-medium"
                      style={{
                        background: 'var(--ink-2)',
                        color: 'var(--ink-text-2)',
                      }}
                    >
                      {kindLabel(selected.kind)}
                    </span>
                    <span className="truncate">{selected.source_app || '—'}</span>
                    {selected.pinned && (
                      <Icon name="pin" size={11} style={{ color: 'var(--ink-accent-text)' }} />
                    )}
                    <span className="ml-auto shrink-0">
                      {formatRelativeTime(selected.updated_at, zh)}
                    </span>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5">
                    {selected.kind === 'image' && selected.image_url ? (
                      <div className="space-y-2">
                        <div
                          className="rounded-lg border p-2 flex items-center justify-center overflow-hidden"
                          style={{
                            borderColor: 'var(--ink-line)',
                            background:
                              'repeating-conic-gradient(rgba(128,128,128,0.12) 0% 25%, transparent 0% 50%) 50% / 16px 16px',
                          }}
                        >
                          <img
                            src={apiUrl(selected.image_url)}
                            alt={selected.preview}
                            className="max-h-[min(300px,42vh)] max-w-full object-contain rounded"
                          />
                        </div>
                        <div className="text-[10.5px]" style={{ color: 'var(--ink-text-3)' }}>
                          {selected.image_w && selected.image_h
                            ? `${selected.image_w} × ${selected.image_h} px · ${formatBytes(selected.byte_size)}`
                            : formatBytes(selected.byte_size)}
                        </div>
                      </div>
                    ) : selected.kind === 'color' ? (
                      <div
                        className="h-24 rounded-lg border shadow-inner flex items-end p-2"
                        style={{
                          background: selected.content.trim(),
                          borderColor: 'var(--ink-line)',
                        }}
                      >
                        <span
                          className="px-2 py-0.5 rounded text-[11px] font-mono"
                          style={{ background: 'rgba(0,0,0,0.55)', color: '#fff' }}
                        >
                          {selected.content.trim()}
                        </span>
                      </div>
                    ) : selected.kind === 'url' ? (
                      <div className="space-y-2">
                        <div
                          className="p-2.5 rounded-lg border break-all font-mono text-[11.5px] leading-relaxed"
                          style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                        >
                          {selected.content}
                        </div>
                        <a
                          href={selected.content.trim()}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md text-[11px] font-medium border"
                          style={{
                            borderColor: 'var(--ink-line)',
                            background: 'var(--ink-2)',
                            color: 'var(--ink-accent-text)',
                          }}
                        >
                          <Icon name="external" size={12} />
                          <span>{t('clipboard.action.openUrl')}</span>
                        </a>
                      </div>
                    ) : selected.kind === 'code' ? (
                      <div className="space-y-1.5">
                        {formattedJson && (
                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={() => setPrettyJson((v) => !v)}
                              className="h-6 px-2 rounded text-[10.5px] border cursor-pointer"
                              style={{
                                borderColor: 'var(--ink-line)',
                                background: 'var(--ink-2)',
                                color: 'var(--ink-text-2)',
                              }}
                            >
                              {prettyJson
                                ? t('clipboard.action.rawJson')
                                : t('clipboard.action.formatJson')}
                            </button>
                          </div>
                        )}
                        <pre
                          className="p-2.5 rounded-lg border text-[11.5px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-words font-mono"
                          style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                        >
                          {prettyJson && formattedJson ? formattedJson : selected.content}
                        </pre>
                      </div>
                    ) : (
                      <div
                        className="p-2.5 rounded-lg border text-[11.5px] leading-relaxed whitespace-pre-wrap break-words"
                        style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                      >
                        {selected.content}
                      </div>
                    )}

                    {/* Metadata row */}
                    <div
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1.5 border-t text-[10.5px]"
                      style={{ borderColor: 'var(--ink-line)', color: 'var(--ink-text-3)' }}
                    >
                      <span>
                        {t('clipboard.meta.source')}:{' '}
                        <span style={{ color: 'var(--ink-text-2)' }}>
                          {selected.source_app || '—'}
                        </span>
                      </span>
                      <span>
                        {t('clipboard.meta.updated')}:{' '}
                        <span style={{ color: 'var(--ink-text-2)' }}>
                          {new Date(selected.updated_at * 1000).toLocaleString()}
                        </span>
                      </span>
                      {selected.kind !== 'image' && (
                        <span>
                          {t('clipboard.meta.chars', { count: selected.content.length })} ·{' '}
                          {t('clipboard.meta.lines', { count: selected.content.split('\n').length })} ·{' '}
                          {formatBytes(selected.byte_size)}
                        </span>
                      )}
                      <span>{t('clipboard.meta.copies', { count: selected.copy_count })}</span>
                    </div>
                  </div>

                  {/* Action Bar */}
                  <footer
                    className="px-3 py-2 border-t flex items-center justify-between gap-2 shrink-0"
                    style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                  >
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handlePaste(selected, Boolean(status?.supported))}
                        className="h-7 px-2.5 rounded-md text-[11px] font-medium flex items-center gap-1.5 cursor-pointer"
                        style={{
                          background: 'var(--ink-accent-strong)',
                          color: 'var(--ink-accent-on)',
                        }}
                      >
                        <Icon name="copy" size={12} />
                        <span>
                          {status?.supported
                            ? t('clipboard.action.paste')
                            : t('clipboard.action.copy')}
                        </span>
                      </button>

                      {status?.supported && (
                        <button
                          type="button"
                          onClick={() => void handlePaste(selected, false)}
                          className="h-7 px-2 rounded-md text-[11px] border cursor-pointer"
                          style={{
                            borderColor: 'var(--ink-line)',
                            background: 'var(--ink-2)',
                            color: 'var(--ink-text-2)',
                          }}
                        >
                          {t('clipboard.action.copy')}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => void handleTogglePin(selected)}
                        className="h-7 px-2 rounded-md text-[11px] border flex items-center gap-1 cursor-pointer"
                        style={{
                          borderColor: 'var(--ink-line)',
                          background: selected.pinned
                            ? 'var(--ink-accent-quiet)'
                            : 'transparent',
                          color: selected.pinned
                            ? 'var(--ink-accent-text)'
                            : 'var(--ink-text-2)',
                        }}
                      >
                        <Icon name={selected.pinned ? 'pinOff' : 'pin'} size={12} />
                        <span>
                          {selected.pinned
                            ? t('clipboard.action.unpin')
                            : t('clipboard.action.pin')}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleDelete(selected)}
                        className="h-7 px-2 rounded-md text-[11px] border flex items-center gap-1 cursor-pointer"
                        style={{
                          borderColor: 'var(--ink-line)',
                          color: 'var(--ink-text-3)',
                        }}
                      >
                        <Icon name="trash" size={12} />
                        <span className="hidden sm:inline">{t('clipboard.action.delete')}</span>
                      </button>
                    </div>

                    <span
                      className="hidden md:block text-[10.5px] truncate"
                      style={{
                        color: toast ? 'var(--ink-accent-text)' : 'var(--ink-text-3)',
                      }}
                      title={t('clipboard.shortcuts')}
                    >
                      {toast || t('clipboard.shortcuts')}
                    </span>
                  </footer>
                </>
              ) : (
                <div
                  className="flex-1 flex items-center justify-center text-[11.5px]"
                  style={{ color: 'var(--ink-text-3)' }}
                >
                  {t('clipboard.empty.title')}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
