import { useMemo, useState, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { Icon } from './icons/Icon'
import { ToolIcon } from './icons/ToolIcon'

/**
 * Component library (part of desktop edit mode): everything **not currently on the desktop**,
 * click once (or drag) to place it onto the desktop whitelist.
 *
 * Rendering and callbacks only: finding a free slot and persisting belongs to Dashboard,
 * the one place that knows the layout. This panel touches neither localStorage nor the backend.
 */

export interface LibraryItem {
  id: string
  title: string
  /** Icon glyph (emoji or image URL); falls back to the category when a cell has no icon */
  icon: string
  kind: 'cell' | 'icon'
  /** Owning app / plugin / category identifier */
  appId?: string
  /** Owning app / plugin / module name, used as the group heading (e.g. zdic, service monitor) */
  appName?: string
  /** The owning app's main icon */
  appIcon?: string
  /** Drawer group heading (appName preferred, group as fallback) */
  group: string
  /** Default grid footprint label (e.g. "2×1", "3×2", "6×2") */
  sizeLabel: string
  /** Already placed on the wall: only listed when "show on-wall" is toggled on */
  onDesktop?: boolean
  /** Zero-based wall page index for on-wall items */
  pageIndex?: number
}

export interface ComponentLibraryProps {
  items: LibraryItem[]
  /** Click = place back on the desktop (a free slot is found automatically) */
  onAdd: (id: string) => void
  /** Click on an already-on-wall item jumps to its page and highlights it */
  onLocate?: (id: string) => void
  /** Appearance & layout settings rendered in the second drawer tab */
  customizePanel?: ReactNode
  /** Rendered inside the unified App sidebar instead of a standalone card */
  inSidebar?: boolean
  /** Edit-mode actions pinned to the bottom of the drawer (refresh / done) */
  footer?: ReactNode
}

export default function ComponentLibrary({ items, onAdd, onLocate, customizePanel, inSidebar = false, footer }: ComponentLibraryProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<'library' | 'customize'>('library')
  const [query, setQuery] = useState('')
  const [showOnDesktop, setShowOnDesktop] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem('ihub_library_collapsed') || '{}') || {}
    } catch {
      return {}
    }
  })
  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [key]: !prev[key] }
      try {
        localStorage.setItem('ihub_library_collapsed', JSON.stringify(next))
      } catch {
        /* ignore storage errors */
      }
      return next
    })
  }
  /** The item being dragged (payload travels in dataTransfer; this only drives visuals) */
  const [dragging, setDragging] = useState<string | null>(null)

  interface AppGroup {
    key: string
    name: string
    icon?: string
    items: LibraryItem[]
  }

  const visibleItems = useMemo(
    () => (showOnDesktop ? items : items.filter((i) => !i.onDesktop)),
    [items, showOnDesktop],
  )

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? visibleItems.filter(
          (i) =>
            i.title.toLowerCase().includes(q) ||
            i.id.toLowerCase().includes(q) ||
            (i.appName && i.appName.toLowerCase().includes(q)),
        )
      : visibleItems

    const map = new Map<string, AppGroup>()
    for (const item of filtered) {
      const key = item.appId || item.appName || item.group
      const name = item.appName || item.group
      const icon = item.appIcon || (item.kind === 'icon' ? item.icon : undefined)
      if (!map.has(key)) {
        map.set(key, { key, name, icon, items: [] })
      }
      map.get(key)!.items.push(item)
    }

    // On-wall locate items sit at the end of each group; within each bucket icons then cards, alphabetical
    for (const g of map.values()) {
      g.items.sort((a, b) => {
        if (Boolean(a.onDesktop) !== Boolean(b.onDesktop)) return a.onDesktop ? 1 : -1
        if (a.kind !== b.kind) return a.kind === 'icon' ? -1 : 1
        return a.title.localeCompare(b.title)
      })
    }

    return [...map.values()]
  }, [visibleItems, query])

  return (
    <aside
      data-component-library
      aria-label={t('dashboard.library')}
      className={
        inSidebar
          ? 'bento-library flex min-h-0 w-full flex-1 flex-col bg-transparent'
          : 'bento-library w-64 shrink-0 flex flex-col rounded-[var(--radius-lg)] border border-[var(--ink-line-strong)] bg-[var(--ink-2)]'
      }
    >
      <header className="flex items-center gap-1 border-b border-[var(--ink-line)] p-1.5">
        <button
          type="button"
          onClick={() => setTab('library')}
          aria-pressed={tab === 'library'}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius)] px-2 py-1.5 text-[12px] font-medium transition-colors ${
            tab === 'library'
              ? 'bg-[var(--ink-accent-quiet)] text-[var(--ink-accent-text)]'
              : 'text-[var(--ink-text-2)] hover:bg-[var(--ink-3)] hover:text-[var(--ink-text)]'
          }`}
        >
          <Icon name="library" size={13} />
          <span>{t('dashboard.library')}</span>
          {visibleItems.length > 0 && (
            <span className="ui-badge ui-badge--identity">{visibleItems.length}</span>
          )}
        </button>
        {customizePanel && (
          <button
            type="button"
            data-pref-trigger
            onClick={() => setTab('customize')}
            aria-pressed={tab === 'customize'}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius)] px-2 py-1.5 text-[12px] font-medium transition-colors ${
              tab === 'customize'
                ? 'bg-[var(--ink-accent-quiet)] text-[var(--ink-accent-text)]'
                : 'text-[var(--ink-text-2)] hover:bg-[var(--ink-3)] hover:text-[var(--ink-text)]'
            }`}
          >
            <Icon name="palette" size={13} />
            <span>{t('dashboard.customize.title')}</span>
          </button>
        )}
      </header>

      {tab === 'customize' && customizePanel ? (
        customizePanel
      ) : (
        <>
          <div className="flex items-center gap-2 border-b border-[var(--ink-line)] px-3 py-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('dashboard.library.searchPlaceholder')}
              aria-label={t('dashboard.library.searchAria')}
              className="ui-input min-w-0 flex-1"
            />
            <button
              type="button"
              onClick={() => setShowOnDesktop((v) => !v)}
              aria-pressed={showOnDesktop}
              data-lib-show-on-wall={showOnDesktop ? '1' : '0'}
              title={t('dashboard.library.showOnWallTooltip')}
              className={`shrink-0 rounded-[var(--radius)] border px-2 py-1 text-[11px] transition-colors ${
                showOnDesktop
                  ? 'border-[var(--ink-accent)] bg-[var(--ink-accent-quiet)] text-[var(--ink-accent-text)]'
                  : 'border-[var(--ink-line)] bg-transparent text-[var(--ink-text-3)] hover:text-[var(--ink-text)]'
              }`}
            >
              {t('dashboard.library.showOnWall')}
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-2">
            {visibleItems.length === 0 ? (
              <div className="px-2 py-6 text-center ui-meta">
                {t('dashboard.library.empty')}
              </div>
            ) : groups.length === 0 ? (
              <div className="px-2 py-6 text-center ui-meta">{t('dashboard.library.noMatch')}</div>
            ) : (
              groups.map((group) => {
                // Expand everything while searching so filtered items are never hidden.
                const isCollapsed = !query.trim() && Boolean(collapsedGroups[group.key])
                return (
                <section key={group.key} className="mb-3.5" data-collapsed={isCollapsed ? '1' : undefined}>
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={!isCollapsed}
                    className="flex w-full items-center gap-1.5 rounded-[var(--radius)] px-1.5 py-1 text-[11px] font-medium text-[var(--ink-text-3)] hover:bg-[var(--ink-3)] hover:text-[var(--ink-text)] transition-colors"
                  >
                    <Icon name={isCollapsed ? 'chevronRight' : 'chevron'} size={12} className="shrink-0 text-[var(--ink-text-3)]" />
                    <ToolIcon icon={group.icon} fallback="folder" size={13} />
                    <span className="truncate text-left">{group.name}</span>
                    <span className="ml-auto ui-mono">{group.items.length}</span>
                  </button>
                  {!isCollapsed && (
                  <div className="mt-1 space-y-1">
                    {group.items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        data-library-item={item.id}
                        data-on-desktop={item.onDesktop ? '1' : undefined}
                        draggable={!item.onDesktop}
                        onDragStart={(e) => {
                          if (item.onDesktop) {
                            e.preventDefault()
                            return
                          }
                          // Two payloads: the custom MIME this component reads, plus text/plain as a
                          // fallback that also makes the browser start the drag. The wall handles the drop.
                          e.dataTransfer.setData('application/x-ihub-component', item.id)
                          e.dataTransfer.setData('text/plain', item.id)
                          e.dataTransfer.effectAllowed = 'copy'
                          setDragging(item.id)
                        }}
                        onDragEnd={() => setDragging(null)}
                        onClick={() => (item.onDesktop ? onLocate?.(item.id) : onAdd(item.id))}
                        title={
                          item.onDesktop
                            ? t('dashboard.library.locateTitle', { title: item.title, page: (item.pageIndex ?? 0) + 1 })
                            : t('dashboard.library.itemTooltip', { title: item.title })
                        }
                        className={`flex w-full items-center gap-2 rounded-[var(--radius)] border px-2 py-1.5 text-left transition-colors ${
                          dragging === item.id
                            ? 'border-[var(--ink-accent)] bg-[var(--ink-accent-quiet)] opacity-60'
                            : item.onDesktop
                              ? 'border-[var(--ink-line)] bg-transparent opacity-65 hover:bg-[var(--ink-3)] hover:opacity-90'
                              : 'border-[var(--ink-line)] bg-[var(--ink-3)] hover:bg-[var(--ink-4)]'
                        }`}
                      >
                        <ToolIcon icon={item.icon} fallback={item.kind === 'icon' ? 'plugin' : 'library'} size={14} />
                        <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-text)]">
                          {item.title}
                        </span>
                        <span className="shrink-0 ui-badge">
                          {item.onDesktop ? `P${(item.pageIndex ?? 0) + 1}` : item.sizeLabel}
                        </span>
                        <Icon name={item.onDesktop ? 'chevronRight' : 'plus'} size={12} className="shrink-0 text-[var(--ink-text-3)]" />
                      </button>
                    ))}
                  </div>
                  )}
                </section>
                )
              })
            )}
          </div>

          <footer className="border-t border-[var(--ink-line)] px-3 py-2 ui-meta leading-relaxed">
            {t('dashboard.library.footerPrefix')}
            <b className="font-normal text-[var(--ink-text-2)]">{t('dashboard.library.footerBold')}</b>
            {t('dashboard.library.footerSuffix')}
          </footer>
        </>
      )}
      {footer && <footer className="shrink-0 border-t border-[var(--ink-line)] p-2.5">{footer}</footer>}
    </aside>
  )
}
