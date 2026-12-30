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

  return (
    <div
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ background: 'var(--ink-0)', color: 'var(--ink-text)' }}
    >
      {/* Header + Search */}
      <header
        className={`border-b shrink-0 ${compact ? 'px-3 py-2.5' : 'px-5 py-3.5'}`}
        style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="px-2 py-1 rounded text-xs flex items-center gap-1 cursor-pointer border"
              style={{
                borderColor: 'var(--ink-line)',
                background: 'var(--ink-2)',
                color: 'var(--ink-text-2)',
              }}
            >
              <Icon name="chevronLeft" size={13} />
              <span>{t('clipboard.action.back')}</span>
            </button>
          )}

          <div className="flex items-center gap-2 font-semibold text-sm mr-1">
            <Icon name="clipboard" size={16} />
            <span>{t('clipboard.title')}</span>
            {status && (
              <span
                className="text-[11px] font-normal px-1.5 py-0.5 rounded-full"
                style={{ background: 'var(--ink-2)', color: 'var(--ink-text-3)' }}
              >
                {status.total_items}
              </span>
            )}
          </div>

          <div
            className="flex-1 min-w-[180px] flex items-center gap-2 px-2.5 py-1.5 rounded-md border"
            style={{ background: 'var(--ink-0)', borderColor: 'var(--ink-line)' }}
          >
            <Icon name="search" size={14} style={{ color: 'var(--ink-text-3)' }} />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('clipboard.searchPlaceholder')}
              className="w-full bg-transparent outline-none text-xs"
              style={{ color: 'var(--ink-text)' }}
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="cursor-pointer opacity-70 hover:opacity-100"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {status?.supported && (
              <button
                type="button"
                onClick={status.ax_trusted ? undefined : () => void handleRequestAX()}
                className="px-2 py-1 rounded text-[11px] flex items-center gap-1 border cursor-pointer"
                style={{
                  borderColor: status.ax_trusted ? 'var(--ink-line)' : 'var(--ink-warn, #d97706)',
                  background: status.ax_trusted ? 'var(--ink-2)' : 'transparent',
                  color: status.ax_trusted ? 'var(--ink-text-2)' : 'var(--ink-warn, #d97706)',
                }}
              >
                <Icon name="shield" size={12} />
                <span>
                  {status.ax_trusted
                    ? t('clipboard.status.axReady')
                    : t('clipboard.status.axPrompt')}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setAdding((v) => !v)}
              className="px-2.5 py-1 rounded text-xs flex items-center gap-1 border cursor-pointer"
              style={{
                borderColor: 'var(--ink-line)',
                background: 'var(--ink-2)',
                color: 'var(--ink-text-2)',
              }}
            >
              <Icon name="plus" size={13} />
              <span>{t('clipboard.action.add')}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleClearUnpinned()}
              className="px-2.5 py-1 rounded text-xs flex items-center gap-1 border cursor-pointer"
              style={{
                borderColor: 'var(--ink-line)',
                background: 'transparent',
                color: 'var(--ink-text-3)',
              }}
            >
              <Icon name="broom" size={13} />
              {!compact && <span>{t('clipboard.action.clear')}</span>}
            </button>
          </div>
        </div>

        {/* Category filter chips */}
        <div className="flex items-center justify-between gap-2 mt-2.5 flex-wrap">
          <div className="flex items-center gap-1 flex-wrap">
            {filters.map((f) => {
              const active = filter === f.id
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilter(f.id)}
                  className="px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer transition-colors"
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
          <span className="text-[11px]" style={{ color: 'var(--ink-text-3)' }}>
            {status?.watching ? t('clipboard.status.watching') : t('clipboard.status.manual')}
          </span>
        </div>

        {/* Optional quick-add snippet drawer */}
        {adding && (
          <div
            className="mt-3 p-2.5 rounded-lg border flex flex-col gap-2"
            style={{ background: 'var(--ink-0)', borderColor: 'var(--ink-line)' }}
          >
            <textarea
              rows={3}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              placeholder={t('clipboard.addPlaceholder')}
              className="w-full bg-transparent outline-none text-xs resize-y font-mono"
              style={{ color: 'var(--ink-text)' }}
              autoFocus
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setAdding(false)}
                className="px-2.5 py-1 rounded text-xs cursor-pointer"
                style={{ color: 'var(--ink-text-3)' }}
              >
                {t('clipboard.addCancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleAddSubmit()}
                className="px-3 py-1 rounded text-xs font-medium cursor-pointer"
                style={{
                  background: 'var(--ink-accent)',
                  color: '#fff',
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
          className="w-[42%] min-w-[240px] max-w-[440px] border-r overflow-y-auto p-2 space-y-1"
          style={{ borderColor: 'var(--ink-line)', background: 'var(--ink-0)' }}
        >
          {loading ? (
            <div className="p-6 text-xs text-center" style={{ color: 'var(--ink-text-3)' }}>
              …
            </div>
          ) : items.length === 0 ? (
            <div className="p-6 text-center space-y-1.5">
              <div className="text-xs font-medium" style={{ color: 'var(--ink-text-2)' }}>
                {query || filter !== 'all'
                  ? t('clipboard.empty.filtered')
                  : t('clipboard.empty.title')}
              </div>
              {!query && filter === 'all' && (
                <p className="text-[11px] leading-relaxed" style={{ color: 'var(--ink-text-3)' }}>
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
                  className="w-full text-left px-2.5 py-2 rounded-lg transition-colors cursor-pointer border"
                  style={{
                    background: isSelected ? 'var(--ink-accent-quiet)' : 'transparent',
                    borderColor: isSelected ? 'var(--ink-accent)' : 'transparent',
                  }}
                >
                  <div className="flex items-start gap-2">
                    {item.kind === 'color' ? (
                      <span
                        className="w-4 h-4 rounded-sm border shrink-0 mt-0.5"
                        style={{
                          background: item.content.trim(),
                          borderColor: 'var(--ink-line)',
                        }}
                      />
                    ) : item.kind === 'image' && item.image_url ? (
                      <img
                        src={apiUrl(item.image_url)}
                        alt=""
                        className="w-8 h-8 rounded object-cover border shrink-0"
                        style={{ borderColor: 'var(--ink-line)' }}
                      />
                    ) : null}

                    <div className="min-w-0 flex-1">
                      <div
                        className="text-xs leading-snug line-clamp-2 break-all"
                        style={{
                          color: isSelected ? 'var(--ink-text)' : 'var(--ink-text-2)',
                          fontFamily: item.kind === 'code' || item.kind === 'color' ? 'monospace' : undefined,
                        }}
                      >
                        {item.preview}
                      </div>
                      <div
                        className="mt-1 flex items-center gap-1.5 text-[10px]"
                        style={{ color: 'var(--ink-text-3)' }}
                      >
                        {item.pinned && (
                          <Icon name="pin" size={10} style={{ color: 'var(--ink-accent-text)' }} />
                        )}
                        <span
                          className="px-1.5 py-0.2 rounded"
                          style={{ background: 'var(--ink-2)' }}
                        >
                          {kindLabel(item.kind)}
                        </span>
                        {item.source_app && <span className="truncate">{item.source_app}</span>}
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
        </section>

        {/* Right: Rich Preview Pane */}
        <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {selected ? (
            <>
              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {selected.kind === 'image' && selected.image_url ? (
                  <div className="space-y-3">
                    <div
                      className="rounded-lg border p-3 flex items-center justify-center overflow-hidden"
                      style={{
                        borderColor: 'var(--ink-line)',
                        background:
                          'repeating-conic-gradient(rgba(128,128,128,0.12) 0% 25%, transparent 0% 50%) 50% / 16px 16px',
                      }}
                    >
                      <img
                        src={apiUrl(selected.image_url)}
                        alt={selected.preview}
                        className="max-h-[340px] max-w-full object-contain rounded"
                      />
                    </div>
                    <div className="text-xs" style={{ color: 'var(--ink-text-2)' }}>
                      {selected.image_w && selected.image_h
                        ? `${selected.image_w} × ${selected.image_h} px · ${formatBytes(selected.byte_size)}`
                        : formatBytes(selected.byte_size)}
                    </div>
                  </div>
                ) : selected.kind === 'color' ? (
                  <div className="space-y-3">
                    <div
                      className="h-36 rounded-xl border shadow-inner flex items-end p-3"
                      style={{
                        background: selected.content.trim(),
                        borderColor: 'var(--ink-line)',
                      }}
                    >
                      <span
                        className="px-2.5 py-1 rounded text-xs font-mono"
                        style={{ background: 'rgba(0,0,0,0.55)', color: '#fff' }}
                      >
                        {selected.content.trim()}
                      </span>
                    </div>
                  </div>
                ) : selected.kind === 'url' ? (
                  <div className="space-y-3">
                    <div
                      className="p-3.5 rounded-lg border break-all font-mono text-xs leading-relaxed"
                      style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                    >
                      {selected.content}
                    </div>
                    <a
                      href={selected.content.trim()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border"
                      style={{
                        borderColor: 'var(--ink-line)',
                        background: 'var(--ink-2)',
                        color: 'var(--ink-accent-text)',
                      }}
                    >
                      <Icon name="external" size={13} />
                      <span>{t('clipboard.action.openUrl')}</span>
                    </a>
                  </div>
                ) : selected.kind === 'code' ? (
                  <div className="space-y-2">
                    {formattedJson && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => setPrettyJson((v) => !v)}
                          className="px-2 py-1 rounded text-[11px] border cursor-pointer"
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
                      className="p-3.5 rounded-lg border text-xs leading-relaxed overflow-x-auto whitespace-pre-wrap break-words font-mono"
                      style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                    >
                      {prettyJson && formattedJson ? formattedJson : selected.content}
                    </pre>
                  </div>
                ) : (
                  <div
                    className="p-3.5 rounded-lg border text-xs leading-relaxed whitespace-pre-wrap break-words"
                    style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
                  >
                    {selected.content}
                  </div>
                )}

                {/* Metadata table */}
                <div
                  className="grid grid-cols-2 gap-2 pt-2 border-t text-[11px]"
                  style={{ borderColor: 'var(--ink-line)', color: 'var(--ink-text-3)' }}
                >
                  <div>
                    <span className="opacity-70">{t('clipboard.meta.source')}: </span>
                    <span style={{ color: 'var(--ink-text-2)' }}>{selected.source_app || '—'}</span>
                  </div>
                  <div>
                    <span className="opacity-70">{t('clipboard.meta.updated')}: </span>
                    <span style={{ color: 'var(--ink-text-2)' }}>
                      {new Date(selected.updated_at * 1000).toLocaleString()}
                    </span>
                  </div>
                  {selected.kind !== 'image' && (
                    <div>
                      {t('clipboard.meta.chars', { count: selected.content.length })} ·{' '}
                      {t('clipboard.meta.lines', { count: selected.content.split('\n').length })} ·{' '}
                      {formatBytes(selected.byte_size)}
                    </div>
                  )}
                  <div>{t('clipboard.meta.copies', { count: selected.copy_count })}</div>
                </div>
              </div>

              {/* Action Bar */}
              <footer
                className="px-4 py-2.5 border-t flex items-center justify-between gap-2 shrink-0 flex-wrap"
                style={{ background: 'var(--ink-1)', borderColor: 'var(--ink-line)' }}
              >
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handlePaste(selected, Boolean(status?.supported))}
                    className="px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    style={{ background: 'var(--ink-accent)', color: '#fff' }}
                  >
                    <Icon name="copy" size={13} />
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
                      className="px-2.5 py-1.5 rounded-md text-xs border cursor-pointer"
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
                    className="px-2.5 py-1.5 rounded-md text-xs border flex items-center gap-1 cursor-pointer"
                    style={{
                      borderColor: 'var(--ink-line)',
                      background: selected.pinned ? 'var(--ink-accent-quiet)' : 'transparent',
                      color: selected.pinned ? 'var(--ink-accent-text)' : 'var(--ink-text-2)',
                    }}
                  >
                    <Icon name={selected.pinned ? 'pinOff' : 'pin'} size={13} />
                    <span>
                      {selected.pinned ? t('clipboard.action.unpin') : t('clipboard.action.pin')}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleDelete(selected)}
                    className="px-2.5 py-1.5 rounded-md text-xs border flex items-center gap-1 cursor-pointer"
                    style={{
                      borderColor: 'var(--ink-line)',
                      color: 'var(--ink-text-3)',
                    }}
                  >
                    <Icon name="trash" size={13} />
                    <span>{t('clipboard.action.delete')}</span>
                  </button>
                </div>

                <span className="text-[11px]" style={{ color: toast ? 'var(--ink-accent-text)' : 'var(--ink-text-3)' }}>
                  {toast || t('clipboard.shortcuts')}
                </span>
              </footer>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-xs" style={{ color: 'var(--ink-text-3)' }}>
              {t('clipboard.empty.title')}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
