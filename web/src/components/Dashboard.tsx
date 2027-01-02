import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react'
import { createPortal } from 'react-dom'
import ReactGridLayout, {
  noCompactor,
  useContainerWidth,
  type Layout,
  type LayoutItem,
} from 'react-grid-layout'
import 'react-grid-layout/css/styles.css'
import { api, capsules, ApiError, type CardEntry, type Cell, type CellListResult, type CellSeries, type PluginConfigTool, type Tool, type VaultCapsule } from '../api'
import { apiUrl } from '../backendUrl'
import { t, useI18n } from '../i18n'
import Card, { CardState, type CardSpan, type CardTone } from './Card'
import { EmbedCard } from './EmbedCard'
import { Sparkline } from './Sparkline'
import { Icon, type IconName } from './icons/Icon'
import { ToolIcon } from './icons/ToolIcon'
import PanelCustomize from './PanelCustomize'
import ComponentLibrary, { type LibraryItem } from './ComponentLibrary'
import { uiConfirm, uiPrompt } from './DialogHost'
import { vaultCapsuleDescription, vaultCapsuleTitle } from './Launcher'
import type {
  CardSize,
  PackingMode,
  PanelPrefs,
  ThemeMode,
  ThemeSkin,
  WallFolder,
  WallLayoutEntry,
  WallRegion,
} from '../panelPrefs'
import {
  BASE_COLS,
  GRID_GAP,
  PHONE_COLS,
  ROW_PX,
  TABLET_COLS,
  clampEntry,
  fitPages,
  freeHeightBelow,
  FREE_ROWS,
  findFreeSlot,
  fixedIconEntry,
  folderTileId,
  isIconId,
  minBox,
  regionOf,
  rowsForContent,
  tierBox,
  tierOf,
  toBaseEntry,
  visibleItems,
  type PackerItem,
  type VisibleItem,
} from '../wallLayout'
import {
  LOOSE_GROUP,
  planPage,
  reorderRegions,
  type GroupEntry,
  type WallGroup,
} from '../wallGroups'

/**
 * The wall (M1~M6): rendering only.
 *
 * Contract highlights (api-contract.md):
 *  - one GET returns everything (/api/dashboard/cells); loading / empty / error are all local states,
 *    the page never blanks out;
 *  - `status` and `staleness` are computed server-side; updated_at is never re-thresholded here;
 *  - polling follows next_refresh_in from the envelope and pauses while the page is hidden;
 *  - cells with `enabled: false` are hidden by the frontend; a click is a deep link (href), nothing
 *    expands or edits inside the panel;
 *  - dimming reads staleness directly; relative times use Asia/Shanghai in 24-hour form.
 *
 * **Layout**: the bento grid now serves only this wall — every cell is a `.bento-card`, each island
 * packs a `.bento-grid` (styles in `src/bento.css`).
 * Size/visibility prefs are keyed by **cell id** in `panelPrefs.sizes/hidden` (edited by the wall's
 * "Customize" control).
 *
 * **App icons**: render fixed 1×1 icon tiles aggregated from `/api/tools` (minus dashboard itself)
 * and capsules; they share the paged grid with cells, can be dragged freely, but cannot be resized.
 * A click opens a tool page or an HTML capsule in a new tab / the system browser. Icon ids are
 * `tool:<id>` / `app:<relpath>` and share `panelPrefs.hidden/layout` with cells.
 */

/**
 * Default grid footprint per cell: 6×2, unless changed per cell in "Customize" (`panelPrefs.sizes`).
 * The scale lives in `tierBox` (wallLayout.ts): 12-column base × 80px rows.
 */
const DEFAULT_CELL_SPAN: CardSpan = 'md'

/**
 * What a wall with **nothing to preview** (first run, cleared wall) shows while its first cells are on
 * the way: five `md` placeholders, the shape a fresh wall fills with.
 */
const PLACEHOLDER_SPANS: readonly CardSpan[] = ['md', 'md', 'md', 'md', 'md']

/**
 * The cards the **files** already place, as skeleton stand-ins for the first paint.
 *
 * Why: `/api/dashboard/cells` probes every source, so on a cold start it can take seconds — while
 * `wall.layout.json` + `wall.yaml` (and their localStorage copy, `prefs.layout` / `prefs.order` /
 * `prefs.groups`) are already in hand in the first frame. Knowing the blocks but not the cards made every
 * group draw as an empty bar (a wall of folded-looking groups) with five guessed cards floating above
 * the page tabs. A stand-in per known card keeps the wall's real shape from the first frame: blocks keep
 * their contents, each card keeps its own box, and nothing moves when the data lands.
 *
 * The id set is exactly the wall's whitelist (`layout ∪ order`, see `whitelistIds`): a card the wall will
 * draw has a stand-in, and one it will not draw has none. `order` matters on its own because a wall can
 * be described in `wall.yaml` (`cells[].group`) before anything was ever dragged — then the cards are
 * declared but not yet placed, and they are still promised here.
 *
 * Icons and folder tiles are drawn from the preferences themselves (`visibleItems`), so they need no
 * stand-in here.
 */
function previewCellsOf(
  layout: Record<string, WallLayoutEntry>,
  order: readonly string[],
  hidden: Set<string>,
): Cell[] {
  const out: Cell[] = []
  for (const id of new Set([...Object.keys(layout), ...order])) {
    if (hidden.has(id) || isIconId(id)) continue
    out.push({
      id,
      title: '',
      status: 'ok',
      summary: '',
      updated_at: '',
      href: '',
      zone: 'status',
      order: 0,
      enabled: true,
      stale_after: 0,
      source: '',
    })
  }
  return out
}

/**
 * Schematic icon for a cell (component library and card headers): the cells response has no icon field,
 * so give a stable one by id prefix. Cosmetic only — unknown prefixes get a neutral block.
 */
function cellIcon(id: string): IconName {
  const prefix = id.split('.')[0]
  const table: Record<string, IconName> = {
    svc: 'server',
    sync: 'sync',
    kb: 'zdic',
  }
  return table[prefix] ?? 'library'
}

/**
 * Per-cell header icon:
 *   1. Explicit image URL (`cell.icon` starting with https:/http:/data:/./ or `/api/...`), with
 *      automatic fallback on load failure (e.g. an RSS feed whose site has no favicon).
 *   2. Explicit icon name/glyph on `cell.icon`, OR the owning plugin's declared `tool.icon`
 *      (for plugin/tool cards, skipping `svc.*`/`link.*` and explicit `cell.abbr` badges).
 *   3. First-letter / `abbr` monogram fallback.
 */
function CellIcon({ cell, toolIcon }: { cell: Cell; toolIcon?: string }) {
  const [imgFailed, setImgFailed] = useState(false)
  const rawIcon = (cell.icon ?? '').trim()
  const isImageUrl = /^(data:|https?:|\/|\.\/)/.test(rawIcon)

  useEffect(() => {
    setImgFailed(false)
  }, [rawIcon])

  if (rawIcon && isImageUrl && !imgFailed) {
    const src = rawIcon.startsWith('/api/') ? apiUrl(rawIcon) : rawIcon
    return (
      <img
        className="bento-card__icon-img"
        src={src}
        alt=""
        loading="lazy"
        onError={() => setImgFailed(true)}
      />
    )
  }

  const nonUrlCellIcon = rawIcon && !isImageUrl ? rawIcon : ''
  const usePluginIcon =
    !nonUrlCellIcon &&
    Boolean(toolIcon) &&
    !cell.abbr &&
    !cell.id.startsWith('svc.') &&
    !cell.id.startsWith('link.')
  const iconSpec = nonUrlCellIcon || (usePluginIcon ? toolIcon : '')
  if (iconSpec) {
    return (
      <span className="bento-card__monogram bento-card__monogram--icon">
        <ToolIcon icon={iconSpec} fallback="plugin" size={14} />
      </span>
    )
  }

  // homepage's `abbr` badge wins over the initial: a bookmark reads "GH", not "G"
  const badge = (cell.abbr || (cell.title ?? '').trim().slice(0, 1)).toUpperCase()
  return badge ? <span className="bento-card__monogram">{badge}</span> : null
}

function owningToolIcon(cell: Cell, toolIconMap: ReadonlyMap<string, string>): string | undefined {
  const fromSource = (cell.source || '').split(':')[0].trim()
  if (fromSource && toolIconMap.has(fromSource)) return toolIconMap.get(fromSource)
  const fromId = (cell.id || '').split('.')[0].trim()
  if (fromId && toolIconMap.has(fromId)) return toolIconMap.get(fromId)
  return undefined
}

/**
 * The element that actually scrolls for `el`: itself when it overflows, otherwise the nearest
 * overflowing ancestor. Long pages grow past the window and scroll the tool page's content area,
 * while a pinned `pageRows` scrolls the pager itself — drag edge scrolling must not assume which.
 */
function scrollBoxOf(el: HTMLElement | null): HTMLElement | null {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node.scrollHeight - node.clientHeight > 4) return node
  }
  return null
}

/** Cell status → header dot tone (alert = red, using Card's error level) */
const TONE: Record<Cell['status'], CardTone> = { ok: 'ok', warn: 'warn', alert: 'error' }

const STATUS_STYLE: Record<
  Cell['status'],
  { dot: string; text: string; badge: string; border: string; labelKey: string }
> = {
  ok: {
    dot: 'ui-dot ui-dot--ok',
    text: 'text-[var(--ink-ok-text)]',
    badge: 'ui-badge ui-badge--ok',
    border: 'border-[var(--ink-line)]',
    labelKey: 'dashboard.status.ok',
  },
  warn: {
    dot: 'ui-dot ui-dot--warn',
    text: 'text-[var(--ink-warn-text)]',
    badge: 'ui-badge ui-badge--warn',
    border: 'border-[var(--ink-warn)]',
    labelKey: 'dashboard.status.warn',
  },
  alert: {
    dot: 'ui-dot ui-dot--error',
    text: 'text-[var(--ink-danger-text)]',
    badge: 'ui-badge ui-badge--error',
    border: 'border-[var(--ink-danger)]',
    labelKey: 'dashboard.status.alert',
  },
}

// Zones retired in phase C (D7): `zone/order` only remains as ordering metadata for the default
// placement (see findFreeSlot in wallLayout.ts); page dots and folders replaced the visual zone headers.

/** Absolute time: Asia/Shanghai, 24-hour (contract §1) */
const ABS_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const CLOCK_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

function absTime(iso: string): string {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? '—' : ABS_FMT.format(t)
}

/** Relative time: computed once per render, so the panel stays still instead of ticking every second */
function relTime(iso: string, now: number): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return '—'
  const diff = now - parsed
  if (diff < 60_000) return t('dashboard.age.justNow')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return t('dashboard.age.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('dashboard.age.hours', { count: hours })
  const days = Math.floor(hours / 24)
  if (days <= 3) return t('dashboard.age.days', { count: days })
  return absTime(iso)
}

/**
 * Last-known wall data for an instant, flicker-free refresh: localStorage is only a first-paint
 * cache (the server response replaces it silently a moment later), exactly like the layout cache in
 * `panelPrefs`. A response with pending cells is not cached — it is not a finished picture.
 */
const CELLS_CACHE_KEY = 'ihub.panel.cells.v1'
const HISTORY_CACHE_KEY = 'ihub.panel.history.v1'

function loadCellsCache(): CellListResult | null {
  try {
    const raw = window.localStorage.getItem(CELLS_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CellListResult
    if (parsed && parsed.ok === true && Array.isArray(parsed.cells)) return parsed
  } catch {
    /* unreadable cache: first paint falls back to the skeletons */
  }
  return null
}

function saveCellsCache(result: CellListResult): void {
  try {
    if (result.cells.some((c) => c.pending)) {
      window.localStorage.removeItem(CELLS_CACHE_KEY)
      return
    }
    window.localStorage.setItem(CELLS_CACHE_KEY, JSON.stringify(result))
  } catch {
    /* quota / private mode: first paint falls back to the skeletons */
  }
}

function loadHistoryCache(): Record<string, CellSeries> {
  try {
    const raw = window.localStorage.getItem(HISTORY_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, CellSeries>
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    /* ignore */
  }
  return {}
}

function saveHistoryCache(series: Record<string, CellSeries>): void {
  try {
    window.localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(series))
  } catch {
    /* ignore */
  }
}

/** Deep links always open in a new tab / the system handler: the panel must not navigate the host webview */
function linkProps(href: string | undefined) {
  return href ? { href, target: '_blank' as const, rel: 'noreferrer' } : {}
}

/**
 * Handle for the wall's "Customize" control: preference state belongs to the host (App.tsx) —
 * the theme must be applied to `<html data-theme>`, so it has to live at the outermost level.
 */
export interface WallCustomize {
  prefs: PanelPrefs
  /**
   * Desktop edit mode (the phone home screen's "edit"): enables drag handles, remove buttons and the component library.
   * Separate from `open` below (the customize popover) — merging the two once made the popover cover
   * the wall and swallow every handle click (measured).
   */
  editMode: boolean
  setEditMode: (open: boolean) => void
  /** "Customize" popover (appearance + per-cell size/visibility) */
  open: boolean
  setOpen: (open: boolean) => void
  onTheme: (theme: ThemeMode) => void
  onSkin: (skin: ThemeSkin) => void
  onSize: (id: string, size: CardSize | null) => void
  onToggleHidden: (id: string) => void
  onReset: () => void
  /** Phase C: persist drag placement (id → page + in-page position) */
  onLayout: (layout: Record<string, WallLayoutEntry>) => void
  /** Whitelist order (`wall.yaml: cells`) */
  onOrder?: (order: string[]) => void
  /** Phase C: icon folder changes */
  onFolders: (folders: WallFolder[]) => void
  /** Regions: create / rename / delete / resize (one list, both files) */
  onRegions: (regions: WallRegion[]) => void
  /** Move one group to another page, carrying its member cards' layout page in the same update */
  onMoveRegionPage: (id: string, page: number) => void
  /**
   * Declared membership (card id → region id). Written by a drop that lands inside / outside a frame,
   * and cleared with the frame it points at. It is **state**, not a derived value: coordinates alone
   * never move a card in or out of a group.
   */
  onGroups: (groups: Record<string, string>) => void
  /** P2: packing mode (compact packs up / free does not) */
  onPacking: (packing: PackingMode) => void
  /**
   * The wall config files (`~/.ihub/wall.yaml` + `wheel.layout.json`) — the wall itself is configured
   * there, not on this device. `wallPaths` is shown in the customize popover so a human can go edit
   * the file; `wallWarnings` are hand-edit problems (bad YAML, an unknown size tier).
   */
  wallPaths: { yaml: string; layout: string } | null
  wallWarnings: string[]
  /** The file changed while edit mode was on: applying it mid-edit would reflow the grid under the finger */
  wallConflict: boolean
  /** Apply the on-disk config now (the conflict banner's button) */
  onReloadWall: () => void
  /** Pages are the user's: add / rename / delete / reorder (edit mode only) */
  onPages: (pages: string[]) => void
  onDeletePage: (index: number) => void
  onMovePage: (from: number, to: number) => void
  /** Paging (customize popover): phone home screen vs long scrollable page */
  onPageMode: (mode: 'fixed' | 'free') => void
  onPageNav: (nav: 'top' | 'bottom') => void
  onPageNavAlign: (align: 'center' | 'left') => void
  onPageLabel: (label: 'number' | 'name') => void
  onPageRows: (rows: number) => void
}

/** The trend under a card: not a chart, just the shape of the cell's own number. */
function CardTrend({ values, unit }: { values: number[]; unit: string }) {
  // A percentage has a ceiling, so give it one: otherwise a 29% CPU line fills the card height and
  // reads like a spike. Everything else is drawn relative — a price trend should not be flattened by
  // a zero baseline.
  const domain = unit === '%' ? { min: 0, max: 100 } : undefined
  return (
    <div className="mt-3 text-[var(--ink-text-3)] opacity-80">
      <Sparkline values={values} height={22} domain={domain} />
    </div>
  )
}

function CellCard({ cell, toolIcon, now, span, box, editMode, onNatural, measureToken, series, onMutate }: {
  cell: Cell
  /** Declared icon of the owning plugin/tool from `/api/tools` (used when `cell.icon` is absent or fails) */
  toolIcon?: string
  now: number
  span: CardSpan
  /** Actual current grid footprint (drives adaptive block density) */
  box?: { w: number; h: number }
  /** Edit mode: kill every navigation (whole card, card title, detail links) to prevent misclicks */
  editMode: boolean
  /** P3: report the content's natural height (drives content-adaptive height) */
  onNatural?: (px: number) => void
  /** Change it to re-measure (used when auto-height is on) */
  measureToken?: number
  /** The cell's numbers over the last snapshots (`/api/dashboard/history`); absent = no trend */
  series?: CellSeries
  /** Called when an interactive embedded card mutates its backing plugin state */
  onMutate?: () => void
}) {
  const { t } = useI18n()
  const st = STATUS_STYLE[cell.status] ?? STATUS_STYLE.warn
  const detail = cell.detail ?? []
  const blocks = cell.blocks ?? []
  const bw = box?.w ?? (span === 'full' ? 12 : span === 'sm' ? 2 : 6)
  const bh = box?.h ?? (span === 'lg' ? 4 : span === 'sm' ? 1 : 2)
  // How many metrics fit: a 3–4 column card lays them out two per row, so **two rows** (bh ≥ 2) is
  // enough for four — that is homepage's four-number service card (Proxmox: VMs / containers / CPU /
  // memory). A single-row card still shows three at most; wider cards get more.
  const boxBlockLimit =
    bw <= 2 ? 0 : bw <= 4 ? (bh >= 2 ? 4 : 3) : bw <= 8 ? (bh >= 3 ? 6 : 3) : 8
  const blockLimit =
    typeof cell.max_blocks === 'number' && cell.max_blocks > 0
      ? Math.min(8, cell.max_blocks)
      : boxBlockLimit
  const visibleBlocks = blocks.slice(0, blockLimit)
  /** Three points is the minimum that reads as a trend rather than as noise */
  const trend = series && series.v.length >= 3 ? series.v : null
  /**
   * A homepage-style service card: icon + name + description + a row of label/value metrics.
   * Decided by the **cell id prefix**, not by whether this fetch happened to return numbers — a card
   * must not change shape between two polls (or when one endpoint times out).
   */
  const compact = cell.blocks !== undefined || /^(svc\.|link\.(?!group\.))/.test(cell.id)
  const pending = cell.pending === true
  // Quiet staleness cue: no badge or warning text, just the header status dot in amber while the
  // source itself is healthy. Real failures keep their own warn/alert tone (higher priority).
  const staleTone =
    !pending && cell.status === 'ok' && cell.staleness !== undefined && cell.staleness !== 'fresh'
  const staleLabel = staleTone
    ? t(cell.staleness === 'expired' ? 'dashboard.stale.expired' : 'dashboard.stale.stale')
    : ''
  const isBookmarkGroup = cell.id.startsWith('link.group.')
  /** Icon-only tile (homepage `iconsOnly` bookmarks): just the icon/abbr, no title, no status */
  const iconOnly = cell.variant === 'icon'
  // Edit mode always renders as "no link": without an href the browser has no clickable area at all
  const hasLink = !editMode && !!cell.href && cell.href !== '#'
  const summary = cell.summary || '—'

  const meta = (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[10px] text-neutral-500 font-mono">
      <span title={t('dashboard.lastSuccess', { time: cell.updated_at })}>
        {t('dashboard.updatedAt', { time: absTime(cell.updated_at) })}
      </span>
      <span className="truncate" title={t('dashboard.source', { source: cell.source })}>
        · {cell.source}
      </span>
    </div>
  )

  // A cell with no data yet and no rows to show (slow widget / plugin probe) is a skeleton, not an
  // error: the request returned immediately with `pending: true` while the probe runs in the background.
  const pendingSkeleton = pending && detail.length === 0 && blocks.length === 0 && !cell.embed

  // Shared by the normal Card header and the 1×1 service tile's corner dot.
  const statusTone: CardTone = pending ? 'idle' : staleTone ? 'warn' : (TONE[cell.status] ?? 'warn')
  const statusLabel = pending
    ? t('dashboard.cellPending')
    : staleTone
      ? compact
        ? `${staleLabel} · ${relTime(cell.updated_at, now)}`
        : staleLabel
      : compact
        ? `${t(st.labelKey)} · ${relTime(cell.updated_at, now)}`
        : t(st.labelKey)

  // A service card squeezed to one column becomes the same compact tile as a 1×1 bookmark: icon on
  // top, name below, plus its status dot in the corner. Wider boxes keep the service-card layout
  // (header with description, metrics below when there is room).
  if (compact && cell.id.startsWith('svc.') && bw <= 1 && !cell.embed) {
    const tileProps = {
      id: `bento-card-${cell.id}`,
      'data-bento-card': cell.id,
      'data-cell': cell.id,
      'data-status': cell.status,
      'data-staleness': cell.staleness ?? '',
      ...(pending ? { 'data-pending': '1' } : {}),
    }
    const tileClass = `bento-card bento-card--icon bento-card--service-tile${
      editMode ? ' bento-card--editing' : ''
    }`
    const tileBody = (
      <>
        <span
          className={`bento-card__status is-${statusTone} bento-service-tile__status`}
          title={statusLabel}
          aria-label={statusLabel}
        >
          <span className="bento-card__status-dot" aria-hidden="true" />
        </span>
        <CellIcon cell={cell} toolIcon={toolIcon} />
        <span className="bento-icon__label">{cell.title}</span>
      </>
    )
    const tileTitle = editMode
      ? t('dashboard.iconTile.editTitle', { name: cell.title })
      : summary && summary !== cell.title
        ? `${cell.title} — ${summary}`
        : cell.title
    return hasLink ? (
      <a
        {...tileProps}
        {...linkProps(cell.href)}
        className={tileClass}
        onClick={(e) => {
          if (editMode) e.preventDefault()
        }}
        draggable={false}
        title={tileTitle}
      >
        {tileBody}
      </a>
    ) : (
      <div {...tileProps} className={tileClass} title={tileTitle}>
        {tileBody}
      </div>
    )
  }

  return (
    <Card
      id={cell.id}
      loading={pendingSkeleton}
      title={iconOnly ? undefined : cell.title}
      // A service card is clickable **as a whole**; the title stops being its own link so the card keeps
      // a single focus target and a single destination.
      titleHref={!compact && hasLink ? cell.href : undefined}
      surfaceHref={compact && hasLink ? cell.href : undefined}
      span={span}
      icon={<CellIcon cell={cell} toolIcon={toolIcon} />}
      subtitle={compact && !iconOnly ? cell.summary : undefined}
      className={`${compact ? 'bento-card--service' : ''}${iconOnly ? ' bento-card--icononly' : ''}`}
      dataAttrs={{
        'data-cell': cell.id,
        'data-status': cell.status,
        'data-staleness': cell.staleness ?? '',
        ...(pending ? { 'data-pending': '1' } : {}),
      }}
      status={
        iconOnly
          ? undefined
          : {
              // Pending is neutral (grey), not a warning: the probe has simply not answered yet.
              // A healthy cell whose data has aged gets an amber dot (tooltip carries the reason);
              // expired data is not shouted about or counted as an error.
              tone: statusTone,
              // A service card is icon + two lines + a light: the phrase and the age live in the
              // tooltip instead of eating a row of the header.
              label: statusLabel,
              dotOnly: compact || staleTone,
            }
      }
      onNatural={compact ? undefined : onNatural}
      measureToken={measureToken}
      actions={iconOnly || compact ? undefined : (
        <span
          className={`shrink-0 text-[11px] ${st.text}`}
          title={t('dashboard.lastSuccess', { time: cell.updated_at })}
        >
          {relTime(cell.updated_at, now)}
        </span>
      )}
    >
      {/* Service card (homepage's layout): the metrics as label/value blocks, no summary paragraph —
          the description already sits under the title as the subtitle. */}
      {cell.embed ? (
        <EmbedCard cell={cell} editMode={editMode} onMutate={onMutate} />
      ) : compact ? (
        <>
          {visibleBlocks.length > 0 && (
            <div className="bento-card__blocks">
              {visibleBlocks.map((block, i) => (
                <div key={i} className="bento-card__block">
                  {block.label && (
                    <span className={`bento-card__block-label${block.tone && !block.valueOnly ? ` is-${block.tone}` : ''}`}>
                      {block.label}
                    </span>
                  )}
                  <span className={`bento-card__block-value${block.tone ? ` is-${block.tone}` : ''}`}>
                    {block.value}
                  </span>
                </div>
              ))}
            </div>
          )}
          {detail.length > 0 && (
            <ul className="bento-card__notes">
              {detail.map((item, i) => (
                <li key={i}>{item.text}</li>
              ))}
            </ul>
          )}
          {trend && <CardTrend values={trend} unit={series?.u ?? ''} />}
        </>
      ) : isBookmarkGroup ? (
        detail.length === 0 ? (
          <div className="text-xs text-neutral-500">—</div>
        ) : null
      ) : hasLink ? (
        <a
          {...linkProps(cell.href)}
          className="block -mx-1 px-1 py-1 rounded hover:bg-white/[0.04] transition-colors"
          title={t('dashboard.cellLinkTitle', { title: cell.title, href: cell.href })}
        >
          <div className="text-[13px] leading-snug text-neutral-300">
            {summary}
          </div>
          {meta}
        </a>
      ) : (
        <>
          <div className="text-[13px] leading-snug text-neutral-300">
            {summary}
          </div>
          {meta}
        </>
      )}

      {!compact && !cell.embed && detail.length > 0 && (
        <ul className={isBookmarkGroup ? 'space-y-1.5' : 'mt-3 border-t border-white/5 pt-2.5 space-y-1'}>
          {detail.map((item, i) => {
            const iconSrc = item.icon
              ? item.icon.startsWith('/api/')
                ? apiUrl(
                    item.icon.startsWith('/api/links/favicon/')
                      ? `${item.icon}?v=6`
                      : item.icon,
                  )
                : item.icon
              : ''
            const iconEl = iconSrc ? (
              <img
                src={iconSrc}
                alt=""
                aria-hidden="true"
                loading="lazy"
                className="w-3.5 h-3.5 rounded-[3px] shrink-0 object-contain"
                onError={(e) => {
                  e.currentTarget.style.display = 'none'
                }}
              />
            ) : isBookmarkGroup ? (
              <Icon name="link" size={12} className="shrink-0 text-neutral-500" />
            ) : null
            return (
              <li key={i} className="text-xs leading-relaxed flex items-center gap-2 min-w-0">
                {iconEl}
                {!editMode && pickBookmarkHref(item) ? (
                  <a
                    {...linkProps(pickBookmarkHref(item))}
                    title={item.description || undefined}
                    className="text-neutral-300 hover:text-neutral-100 underline decoration-white/20 underline-offset-2 truncate"
                  >
                    {item.text}
                  </a>
                ) : (
                  <span className="text-neutral-400 truncate">{item.text}</span>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {!compact && trend && <CardTrend values={trend} unit={series?.u ?? ''} />}

      {/* Source unreachable: dim only this cell and say what to do, never pretend ok (R2) */}
      {cell.source_error && (
        <div className="mt-3 border-t border-white/5 pt-2 text-[11px] text-amber-300/90">
          {cell.source_error.hint || cell.source_error.message}
        </div>
      )}
    </Card>
  )
}

/** App/capsule icon tile data: renders 1×1 icon or size-adaptive wide card by grid box */
type IconTileData = {
  /** Preference storage key: `app:<id>` / `capsule:<relpath>` (cell ids contain no colon, so these never collide) */
  id: string
  name: string
  /** Emoji, or a data:/https: icon URL from the capsule's bookmark fields */
  icon: string
  /** App = `/apps/<id>` (in-host page change); capsule = the backend's `url` (new tab / system browser) */
  href: string
  kind: 'app' | 'capsule' | 'bookmark'
  /** Subtitle on wide cards (bookmark description, tool summary or capsule description) */
  description?: string
  /** bookmarks only: Homepage's two-letter badge fallback */
  abbr?: string
}

/** Localhost / private LAN / .local: pick the bookmark's LAN address; otherwise its public one. */
function onLanNetwork(): boolean {
  const h = (window.location.hostname || '').toLowerCase()
  if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true
  if (h.endsWith('.localhost') || h.endsWith('.local')) return true
  return /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
}

/** Resolve a bookmark/cell-detail link, honouring the optional `href_lan` / `href_wan` pair. */
function pickBookmarkHref(item: { href?: string; href_lan?: string; href_wan?: string }): string {
  const href = (item.href || '').trim()
  const lan = (item.href_lan || '').trim()
  const wan = (item.href_wan || '').trim()
  return onLanNetwork() ? (lan || href || wan) : (wan || href || lan)
}

/** Homepage's bookmark default description: the hostname of the link. */
function bookmarkHostname(url: string | undefined): string {
  try {
    return new URL(url || '').hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Open an icon item (shared by IconTile clicks and the folder overlay's "open"): the §4.2 launch branch */
function openIconItem(
  item: IconTileData,
  onOpenApp: ((id: string) => void) | undefined,
) {
  if (item.kind === 'bookmark') {
    window.open(item.href, '_blank', 'noopener,noreferrer')
    return
  }
  if (item.kind === 'capsule') {
    window.open(item.href, '_blank', 'noopener,noreferrer')
    return
  }
  // App: in-host page change (App owns the active state; without a callback, native href navigation is the fallback)
  const appId = item.href.replace(/^\/apps\//, '').replace(/^\?tool=/, '')
  onOpenApp?.(appId)
}

function IconTile({
  item,
  box,
  onOpenTool,
  editMode,
}: {
  item: IconTileData
  box: { w: number; h: number }
  /** Page-change callback from the host (App owns the active state); without it, native href navigation is the fallback */
  onOpenTool?: (id: string) => void
  /** Edit mode: icons cannot be opened (drag/remove/resize only) — a stray click would switch the workbench away */
  editMode: boolean
}) {
  const { t } = useI18n()
  const [imgFailed, setImgFailed] = useState(false)
  useEffect(() => {
    setImgFailed(false)
  }, [item.icon])
  const isApp = item.kind === 'app'
  const isExternal = item.kind === 'capsule' || item.kind === 'bookmark'
  const isImage = !imgFailed && /^(data:|https?:|\/|\.\/)/.test(item.icon)
  const iconSrc =
    item.icon.startsWith('/api/') || item.icon.startsWith('/plugins/')
      ? apiUrl(item.icon)
      : item.icon
  const wide = box.w >= 2
  const desc = item.description || ''

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (editMode) {
      e.preventDefault()
      return
    }
    if (item.kind === 'bookmark') return
    if (onOpenTool || isApp) e.preventDefault()
    openIconItem(item, onOpenTool)
  }

  return (
    <a
      id={`bento-card-${item.id}`}
      data-bento-card={item.id}
      data-icon-tile={item.id}
      data-icon-kind={item.kind}
      data-bento-span={wide ? 'md' : 'sm'}
      className={`bento-card ${
        wide ? `bento-card--bookmark is-wide${box.h >= 2 ? ' is-tall' : ''}` : 'bento-card--icon'
      }${editMode ? ' bento-card--editing' : ''}`}
      href={editMode ? undefined : item.href}
      target={isExternal && !editMode ? '_blank' : undefined}
      rel={isExternal && !editMode ? 'noreferrer' : undefined}
      onClick={handleClick}
      draggable={false}
      aria-disabled={editMode || undefined}
      title={
        editMode
          ? t('dashboard.iconTile.editTitle', { name: item.name })
          : desc
            ? `${item.name} — ${desc}`
            : isApp
              ? t('dashboard.iconTile.appTitle', { name: item.name, href: item.href })
              : t('dashboard.iconTile.capsuleTitle', { name: item.name, href: item.href })
      }
    >
      {wide ? (
        <>
          <span className="bento-bookmark__icon" aria-hidden="true">
            {isImage ? (
              <img
                className="bento-bookmark__img"
                src={iconSrc}
                alt=""
                loading="lazy"
                onError={() => setImgFailed(true)}
              />
            ) : (
              <ToolIcon icon={item.icon} fallback="plugin" size={22} />
            )}
          </span>
          <span className="bento-bookmark__text">
            <span className="bento-bookmark__name" data-icon-label={item.id}>
              {item.name}
            </span>
            {desc && (
              <span className="bento-bookmark__desc" title={desc}>
                {desc}
              </span>
            )}
          </span>
        </>
      ) : (
        <>
          {isImage ? (
            <img
              className="bento-icon__img"
              src={iconSrc}
              alt=""
              aria-hidden="true"
              onError={() => setImgFailed(true)}
            />
          ) : (
            <span className="bento-icon__glyph">
              <ToolIcon icon={item.icon} fallback="plugin" size={26} />
            </span>
          )}
          <span className="bento-icon__label" data-icon-label={item.id}>
            {item.name}
          </span>
        </>
      )}
    </a>
  )
}

/**
 * Bookmark tile: resizable card driven by its grid box. At 1×1 it is the familiar icon tile
 * (icon above, name below); a wider box switches to icon-left + name/description-right. Links use
 * `href_lan` / `href_wan` when present (chosen by the network this page is opened from).
 */
function BookmarkTile({
  item,
  box,
  editMode,
}: {
  item: IconTileData
  box: { w: number; h: number }
  editMode: boolean
}) {
  const { t } = useI18n()
  const [imgFailed, setImgFailed] = useState(false)
  const wide = box.w >= 2
  const isImage = !imgFailed && /^(data:|https?:|\/|\.\/)/.test(item.icon)
  const desc = item.description || ''
  const fallback = item.abbr ? (
    <span className="bento-bookmark__abbr">{item.abbr.slice(0, 2).toUpperCase()}</span>
  ) : (
    <ToolIcon icon="link" fallback="plugin" size={wide ? 22 : 26} />
  )
  return (
    <a
      id={`bento-card-${item.id}`}
      data-bento-card={item.id}
      data-icon-tile={item.id}
      data-icon-kind="bookmark"
      data-bookmark-tile={item.id}
      className={`bento-card bento-card--bookmark ${
        wide ? `is-wide${box.h >= 2 ? ' is-tall' : ''}` : 'bento-card--icon'
      }${editMode ? ' bento-card--editing' : ''}`}
      href={editMode ? undefined : item.href || undefined}
      target={editMode ? undefined : '_blank'}
      rel={editMode ? undefined : 'noreferrer'}
      onClick={(e) => {
        if (editMode) e.preventDefault()
      }}
      draggable={false}
      aria-disabled={editMode || undefined}
      title={
        editMode
          ? t('dashboard.iconTile.editTitle', { name: item.name })
          : desc
            ? `${item.name} — ${desc}`
            : item.name
      }
    >
      {wide ? (
        <>
          <span className="bento-bookmark__icon" aria-hidden="true">
            {isImage ? (
              <img
                className="bento-bookmark__img"
                src={item.icon}
                alt=""
                loading="lazy"
                onError={() => setImgFailed(true)}
              />
            ) : (
              fallback
            )}
          </span>
          <span className="bento-bookmark__text">
            <span className="bento-bookmark__name" data-icon-label={item.id}>
              {item.name}
            </span>
            {desc && (
              <span className="bento-bookmark__desc" title={desc}>
                {desc}
              </span>
            )}
          </span>
        </>
      ) : (
        <>
          {isImage ? (
            <img
              className="bento-icon__img"
              src={item.icon}
              alt=""
              aria-hidden="true"
              loading="lazy"
              onError={() => setImgFailed(true)}
            />
          ) : (
            <span className="bento-icon__glyph">{fallback}</span>
          )}
          <span className="bento-icon__label" data-icon-label={item.id}>
            {item.name}
          </span>
        </>
      )}
    </a>
  )
}

/**
 * Icon folder tile (phase C / D7): 1×1 with the first 4 members tiled 2×2; click expands an overlay.
 * Same boundary as the phone: only icons go into folders — wall cells never do.
 */
function FolderTile({
  folder,
  members,
  span,
  onOpen,
  editMode,
}: {
  folder: WallFolder
  members: IconTileData[]
  span: CardSpan
  onOpen: () => void
  /** Edit mode: do not expand the overlay (dragging the folder itself is still allowed) */
  editMode: boolean
}) {
  const { t } = useI18n()
  const id = folderTileId(folder.id)
  return (
    <div
      id={`bento-card-${id}`}
      data-bento-card={id}
      data-folder-tile={folder.id}
      data-bento-span={span}
      className={`bento-card bento-card--${span} bento-card--icon bento-folder${
        editMode ? ' bento-card--editing' : ''
      }`}
      role={editMode ? undefined : 'button'}
      tabIndex={editMode ? undefined : 0}
      aria-disabled={editMode || undefined}
      title={
        editMode
          ? t('dashboard.folderTile.editTitle', { name: folder.name })
          : t('dashboard.folderTile.title', { name: folder.name, count: members.length })
      }
      onClick={editMode ? undefined : onOpen}
      onKeyDown={(e) => {
        if (!editMode && e.key === 'Enter') onOpen()
      }}
    >
      <span className="bento-folder__grid" aria-hidden="true">
        {members.slice(0, 4).map((m) => {
          const isImg = /^(data:|https?:|\/|\.\/)/.test(m.icon)
          const src =
            m.icon.startsWith('/api/') || m.icon.startsWith('/plugins/')
              ? apiUrl(m.icon)
              : m.icon
          return isImg ? (
            <img key={m.id} className="bento-folder__mini" src={src} alt="" />
          ) : (
            <span key={m.id} className="bento-folder__mini">
              <ToolIcon icon={m.icon} fallback="plugin" size={15} />
            </span>
          )
        })}
      </span>
      <span className="bento-icon__label" data-folder-label={folder.id}>
        {folder.name}
      </span>
    </div>
  )
}

/** Folder overlay: member list (open / remove) + rename / dissolve / close. */
function FolderOverlay({
  folder,
  members,
  onOpenMember,
  onRemoveMember,
  onRename,
  onDissolve,
  onClose,
}: {
  folder: WallFolder
  members: IconTileData[]
  onOpenMember: (member: IconTileData) => void
  onRemoveMember: (memberId: string) => void
  onRename: () => void
  onDissolve: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      className="folder-overlay"
      data-folder-overlay={folder.id}
      role="dialog"
      aria-label={t('dashboard.folder.aria', { name: folder.name })}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="folder-overlay__head">
        <span className="folder-overlay__name" data-folder-name={folder.id}>
          {folder.name}
        </span>
        <span className="folder-overlay__count">
          {t('dashboard.folder.count', { count: members.length })}
        </span>
        <button
          data-folder-act="rename"
          onClick={onRename}
          title={t('dashboard.folder.rename')}
          aria-label={t('dashboard.folder.rename')}
        >
          <Icon name="edit" size={13} />
        </button>
        <button
          data-folder-act="dissolve"
          onClick={onDissolve}
          title={t('dashboard.folder.dissolveTooltip')}
          aria-label={t('dashboard.folder.dissolve')}
        >
          <Icon name="trash" size={13} />
        </button>
        <button
          data-folder-act="close"
          onClick={onClose}
          title={t('dashboard.folder.closeTooltip')}
          aria-label={t('common.close')}
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      <ul className="folder-overlay__list">
        {members.map((m) => (
          <li key={m.id} data-folder-member={m.id}>
            <button
              className="folder-overlay__open"
              onClick={() => onOpenMember(m)}
              title={t('dashboard.folder.openMember', { name: m.name })}
            >
              {/^(data:|https?:|\/|\.\/)/.test(m.icon) ? (
                <img
                  className="bento-folder__mini"
                  src={
                    m.icon.startsWith('/api/') || m.icon.startsWith('/plugins/')
                      ? apiUrl(m.icon)
                      : m.icon
                  }
                  alt=""
                />
              ) : (
                <span className="bento-folder__mini">
                  <ToolIcon icon={m.icon} fallback="plugin" size={15} />
                </span>
              )}
              <span className="folder-overlay__label">{m.name}</span>
            </button>
            <button
              data-folder-act="remove"
              onClick={() => onRemoveMember(m.id)}
              title={t('dashboard.folder.removeMember')}
              aria-label={t('dashboard.folder.removeMemberAria', { name: m.name })}
            >
              <Icon name="close" size={12} />
            </button>
          </li>
        ))}
        {members.length === 0 && (
          <li className="folder-overlay__empty">{t('dashboard.folder.empty')}</li>
        )}
      </ul>
    </div>
  )
}

/**
 * One **group block**: a titled container on the page grid.
 *
 * It is a real container — the cards are its children, laid out in its own grid — which is the whole
 * point of the model. Nothing here positions it: `grid-column: span N` and document order decide, and
 * `align-items: start` on the page makes its height its contents. That is also why folding needs no
 * arithmetic: hiding the body leaves a header bar, and the line shrinks to its tallest remaining block,
 * which is exactly "fold the short group and nothing below moves; fold the tall one and everything
 * below rises by a row".
 */
function GroupBlock({
  group,
  rows,
  cols,
  editMode,
  renaming,
  pageOptions,
  dragging,
  dropTarget,
  onToggle,
  onStartRename,
  onCommitRename,
  onRemove,
  onResizeStart,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  onMoveStep,
  onMoveToPage,
  children,
}: {
  group: WallGroup
  /** Rows the group's cards need (used only to size the empty area under them) */
  rows: number
  /** Columns this block spans */
  cols: number
  editMode: boolean
  renaming: boolean
  /** Choices for the edit-mode "move to page" selector (empty when only one page exists) */
  pageOptions: { page: number; label: string }[]
  dragging: boolean
  dropTarget: boolean
  onToggle: (id: string) => void
  onStartRename: (id: string) => void
  onCommitRename: (id: string, name: string) => void
  onRemove: (id: string) => void
  onResizeStart: (e: ReactPointerEvent) => void
  onDragStart: (id: string, e: ReactDragEvent<HTMLElement>) => void
  onDragEnd: () => void
  onDragOver: (id: string, e: ReactDragEvent<HTMLElement>) => void
  onDragLeave: (id: string) => void
  onDrop: (id: string, e: ReactDragEvent<HTMLElement>) => void
  onMoveStep: (id: string, dir: -1 | 1) => void
  onMoveToPage: (id: string, page: number) => void
  children: ReactNode
}) {
  const { t } = useI18n()
  return (
    <section
      className={`wall-block${group.collapsed ? ' is-collapsed' : ''}${dragging ? ' is-dragging' : ''}${dropTarget ? ' is-drop-target' : ''}`}
      data-wall-region={group.id}
      data-region-collapsed={group.collapsed ? '1' : '0'}
      data-region-dragging={dragging ? '1' : undefined}
      data-region-drop={dropTarget ? '1' : undefined}
      // page,span — the box that used to be here is gone; a group has no coordinates of its own
      data-region-box={`${group.page},${group.span}`}
      data-region-rows={rows}
      style={{ gridColumn: `span ${cols}` }}
      onDragOver={(e) => onDragOver(group.id, e)}
      onDragLeave={(e) => {
        const next = e.relatedTarget as Node | null
        if (!next || !e.currentTarget.contains(next)) onDragLeave(group.id)
      }}
      onDrop={(e) => onDrop(group.id, e)}
    >
      <div
        className="wall-block__head"
        data-region-head={group.id}
        title={group.name || undefined}
        onDoubleClick={() => editMode && onStartRename(group.id)}
      >
        {editMode && !renaming && (
          <span
            className="wall-block__drag"
            data-region-drag={group.id}
            role="button"
            tabIndex={0}
            draggable
            title={t('dashboard.region.move')}
            aria-label={t('dashboard.region.move')}
            onDoubleClick={(e) => e.stopPropagation()}
            onDragStart={(e) => onDragStart(group.id, e)}
            onDragEnd={onDragEnd}
            onKeyDown={(e: ReactKeyboardEvent<HTMLElement>) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault()
                onMoveStep(group.id, -1)
              }
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault()
                onMoveStep(group.id, 1)
              }
            }}
          >
            <Icon name="drag" size={14} />
          </span>
        )}
        {renaming ? (
          <input
            className="wall-block__input"
            data-region-input={group.id}
            autoFocus
            defaultValue={group.name}
            onBlur={(e) => onCommitRename(group.id, e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onCommitRename(group.id, e.currentTarget.value)
              if (e.key === 'Escape') onCommitRename(group.id, group.name)
            }}
          />
        ) : (
          <span className="wall-block__name" data-region-label={group.id}>
            {group.name || t('dashboard.region.unnamed')}
          </span>
        )}
        {editMode && !renaming && pageOptions.length > 1 && (
          <select
            className="wall-block__page"
            data-region-page={group.id}
            value={String(group.page)}
            title={t('dashboard.region.moveToPage')}
            aria-label={t('dashboard.region.moveToPage')}
            onDoubleClick={(e) => e.stopPropagation()}
            onChange={(e) => onMoveToPage(group.id, Number(e.currentTarget.value))}
          >
            {pageOptions.map((option) => (
              <option key={option.page} value={String(option.page)}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        {editMode && (
          <button
            type="button"
            className="wall-block__remove"
            data-region-remove={group.id}
            title={t('dashboard.region.remove')}
            aria-label={t('dashboard.region.remove')}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              onRemove(group.id)
            }}
          >
            <Icon name="close" size={12} />
          </button>
        )}
        {/* Collapse works in **both** modes: folding a group is looking at the wall, not editing it */}
        <button
          type="button"
          className="wall-block__toggle"
          data-region-toggle={group.id}
          aria-expanded={!group.collapsed}
          title={group.collapsed ? t('dashboard.region.expand') : t('dashboard.region.collapse')}
          aria-label={group.collapsed ? t('dashboard.region.expand') : t('dashboard.region.collapse')}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onToggle(group.id)
          }}
        >
          <Icon name="chevron" size={13} />
        </button>
      </div>
      {group.collapsed ? null : <div className="wall-block__body">{children}</div>}
      {editMode && !group.collapsed && (
        <span
          className="wall-block__resize"
          data-region-resize={group.id}
          title={t('dashboard.region.resize')}
          onPointerDown={onResizeStart}
        />
      )}
    </section>
  )
}

/**
 * One block's grid. A `ReactGridLayout` per group, at the block's **own** column count: a 6-column group
 * is a 6-column world, so no card can be placed in a column its group does not have. Compaction is
 * plain vertical, because the block *is* the boundary — the old region-aware compactor existed only to
 * stop cards floating in and out of a frame that shared the page's coordinate space.
 */
function GroupGrid({
  id,
  members,
  items,
  cols,
  rowHeight,
  gap,
  editMode,
  renderItem,
  onDragStart,
  onDrag,
  onDragStop,
  onResizeStop,
}: {
  id: string
  members: GroupEntry[]
  items: VisibleItem[]
  cols: number
  rowHeight: number
  gap: number
  editMode: boolean
  renderItem: (item: VisibleItem) => ReactNode
  onDragStart: (blockId: string, layout: Layout, oldItem: LayoutItem | null, newItem: LayoutItem | null) => void
  onDrag: (
    blockId: string,
    layout: Layout,
    oldItem: LayoutItem | null,
    newItem: LayoutItem | null,
    placeholder: LayoutItem | null,
    e: Event,
  ) => void
  onDragStop: (blockId: string, layout: Layout, oldItem: LayoutItem | null, newItem: LayoutItem | null) => void
  onResizeStop: (blockId: string, layout: Layout, oldItem: LayoutItem | null, newItem: LayoutItem | null) => void
}) {
  /**
   * A block measures **its own** content box. Deriving the grid width from the page width and the span
   * was wrong twice over: it forgot the block's own border and padding (measured: 10px of card hanging
   * outside the frame — the 下载 & 网络 group had all four of its cards past its right border), and it
   * read the page width before the page had one, so two `span: 12` groups on the same page came out
   * 903px and 1360px wide. Nothing outside a block can know how wide the inside of it is, so the block
   * asks instead of being told.
   */
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [hostW, setHostW] = useState(0)
  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const measure = () => setHostW(Math.floor(el.clientWidth))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const byId = useMemo(() => new Map(items.map((it) => [it.id, it])), [items])
  /**
   * A **stable** layout array. React Grid Layout re-syncs when this array's identity changes, so a fresh
   * array on every parent render (`items` is rebuilt by the cells poll every 3s) made it reposition
   * cards forever — see the note on `layoutKey` in the dashboard for the whole loop.
   */
  // Key on the **full geometry too**, not just the ids: a size preset or a resize changes w/h without
  // changing which cards exist, so an id-only key handed React Grid Layout the old dimensions and every
  // later drag wrote them back — measured as a card that shrank from 6×2 to 6×1 the moment you touched it.
  const layoutKey = members
    .map((m) => `${m.id}:${m.x},${m.y},${m.w},${m.h}:${byId.get(m.id)?.kind ?? ''}`)
    .join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout: Layout = useMemo(() => members.flatMap((entry) => {
    const it = byId.get(entry.id)
    if (!it) return []
    const min = minBox(it.kind)
    const fixed = it.kind === 'folder'
    return [{
      i: it.id,
      x: entry.x,
      y: entry.y,
      w: entry.w,
      h: entry.h,
      minW: Math.min(min.minW, cols),
      minH: min.minH,
      ...(fixed ? { maxW: 1, maxH: 1, isResizable: false } : { maxW: cols }),
    }]
  }), [layoutKey, cols]) // eslint-disable-line react-hooks/exhaustive-deps
  // NB: the host div renders **unconditionally** — the width measurement lives in a `useEffect([])`
  // that runs on the first commit, so returning early here (an empty group at first paint, before the
  // cards exist) meant the effect ran with nothing to observe and never ran again: `hostW` stayed 0 and
  // the grid never appeared once the cards arrived (measured: five of six groups drawn empty).
  return (
    <div className="wall-block__grid-host" ref={hostRef} data-block-cols={cols} data-block-id={id}>
      {hostW > 0 && layout.length > 0 && (
        <ReactGridLayout
          className="wall-block__grid"
          layout={layout}
          width={hostW}
          gridConfig={{ cols, rowHeight, margin: [gap, gap], containerPadding: [0, 0] }}
          // `noCompactor`: **the model already compacts** (`settleGroup`). Letting React Grid Layout
          // compact as well meant it floated every card up inside its own column and threw away the
          // arrangement the model had just computed — measured as a page whose links and icons dissolved
          // into scattered rows the moment they were rendered.
          compactor={noCompactor}
          dragConfig={{
            enabled: editMode,
            bounded: false,
            threshold: 3,
            cancel: '[data-remove-handle],[data-size-menu],[data-no-drag],.react-resizable-handle',
          }}
          resizeConfig={{ enabled: editMode, handles: ['se'] }}
          onDragStart={(_l, o, n) => onDragStart(id, _l, o, n)}
          onDrag={(_l, o, n, ph, e) => onDrag(id, _l, o, n, ph, e)}
          onDragStop={(_l, o, n) => onDragStop(id, _l, o, n)}
          onResizeStop={(_l, o, n) => onResizeStop(id, _l, o, n)}
        >
          {layout.map((l) => {
            const it = byId.get(l.i)
            return it ? renderItem(it) : <div key={l.i} />
          })}
        </ReactGridLayout>
      )}
    </div>
  )
}

export default function Dashboard({
  customize,
  tools = [],
  plugins = [],
  registryNonce = 0,
  onOpenTool,
  sidebarEditHost,
}: {
  customize?: WallCustomize
  /** Tool list (already fetched by App from /api/tools): one of the sources for desktop icons */
  tools?: Tool[]
  /** Plugin declarations (/api/plugins): the **only** truth about cell ownership (the tiles field says who produces what) */
  plugins?: PluginConfigTool[]
  /**
   * Bumped by App when the tool list / plugin set changed (a plugin installed or removed while the window
   * is open). The wall's own poll follows `next_refresh_in` (up to 60s); this makes a fresh install land
   * immediately instead of looking broken for a minute.
   */
  registryNonce?: number
  /** Clicking a tool icon = in-host page change (App's handleSelectTool) */
  onOpenTool?: (id: string) => void
  /** Host sidebar container into which the edit drawer is portaled */
  sidebarEditHost?: HTMLElement | null
}) {
  const { t, lang } = useI18n()
  const toolIconMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const tool of tools) {
      if (tool.id && tool.icon) map.set(tool.id, tool.icon)
    }
    return map
  }, [tools])
  // The last known snapshot paints the real cards on the very first frame of a refresh; the live
  // request runs immediately behind it and replaces the state silently if anything changed. A static
  // export embeds its data synchronously, so no request/skeleton is needed at all.
  const [data, setData] = useState<CellListResult | null>(
    () => loadCellsCache(),
  )
  /** First-screen request in flight (only true without a cached snapshot: then skeletons show) */
  const [loading, setLoading] = useState(() => data === null)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<{ message: string; hint: string } | null>(null)
  /** Mini trends, one request for the whole wall (`/api/dashboard/history`); empty until snapshots exist */
  const [history, setHistory] = useState<Record<string, CellSeries>>(
    () => loadHistoryCache(),
  )
  /** One-line human-readable error when "open in browser" fails (silent on success: the browser opens by itself) */
  const [webError, setWebError] = useState('')

  /** Library HTML capsules (icon source): best-effort — if unreadable, draw nothing; the wall still works */
  const [vaultCapsules, setVaultCapsules] = useState<VaultCapsule[]>([])
  useEffect(() => {
    let alive = true
    void capsules
      .list()
      .then((res) => {
        if (alive) setVaultCapsules(res.capsules.filter((c) => c.enabled !== false))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [lang])
  /** Single-URL bookmarks (capsule-style 1×1 icon tiles with website favicons) */
  const [bookmarks, setBookmarks] = useState<CardEntry[]>([])

  const dataRef = useRef<CellListResult | null>(data)
  const mounted = useRef(true)
  const mutateTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadGen = useRef(0)

  const load = useCallback(async (force = false) => {
    const gen = ++loadGen.current
    const alive = () => mounted.current && gen === loadGen.current
    setRefreshing(true)
    // Icon sources refresh in parallel with the wall: each applies as soon as it arrives, and a
    // failed capsules read silently degrades to tool icons only. They must never delay the cells.
    void capsules
      .list()
      .then((res) => {
        if (alive()) setVaultCapsules(res.capsules.filter((c) => c.enabled !== false))
      })
      .catch(() => {
        if (alive()) setVaultCapsules([])
      })
    void api
      .linksList()
      .then((res) => {
        if (!alive()) return
        const list = res.groups.flatMap((g) => g.entries).filter((e) => e.enabled !== false && !!e.href)
        setBookmarks(list)
      })
      .catch(() => {
        if (alive()) setBookmarks([])
      })
    try {
      const res = await api.dashboardCells(force)
      if (!alive()) return
      dataRef.current = res
      setData(res)
      saveCellsCache(res)
      setError(null)
      // Trends ride along **after** the cells: the wall paints without waiting for them, a wall with
      // no snapshots simply has no trend, and a failed history is not a failed wall.
      api
        .dashboardHistory(48)
        .then((trends) => {
          if (alive()) {
            setHistory(trends.series)
            saveHistoryCache(trends.series)
          }
        })
        .catch(() => {
          if (alive()) setHistory({})
        })
    } catch (e) {
      if (!alive()) return
      // Dim only this block: keep the last successful data (show it if present), never a blank page
      setError({
        message: e instanceof Error ? e.message : String(e),
        hint: e instanceof ApiError ? e.hint : '',
      })
    } finally {
      if (alive()) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  const scheduleMutateRefresh = useCallback(() => {
    if (mutateTimer.current) clearTimeout(mutateTimer.current)
    mutateTimer.current = setTimeout(() => {
      mutateTimer.current = null
      void load()
    }, 300)
  }, [load])

  useEffect(() => () => {
    if (mutateTimer.current) clearTimeout(mutateTimer.current)
  }, [])

  // Polling: follow next_refresh_in from the envelope (default 60s, clamped to 15~300s), pause while the
  // page is hidden (visibilitychange), and fetch immediately plus resume when it becomes visible again.
  useEffect(() => {
    mounted.current = true
    let cancelled = false
    let handle: ReturnType<typeof setTimeout> | undefined

    const nextDelayMs = () => {
      const secs = dataRef.current?.next_refresh_in
      // 0–2 s means a background refresh is running or a partial result is filling in: come back
      // quickly (1 s floor while there are cells) instead of waiting a full TTL. An empty wall has
      // no refresh to chase.
      const floor = (dataRef.current?.total ?? 0) > 0 ? 1 : 15
      const wait = typeof secs === 'number' && secs >= 0 ? Math.min(Math.max(secs, floor), 300) : 60
      return wait * 1000
    }
    const schedule = () => {
      if (cancelled || document.hidden) return
      clearTimeout(handle)
      handle = setTimeout(async () => {
        await load()
        schedule()
      }, nextDelayMs())
    }
    const onVisibility = () => {
      clearTimeout(handle)
      if (document.hidden || cancelled) return
      void load().then(schedule)
    }

    void load().then(schedule)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      mounted.current = false
      clearTimeout(handle)
      document.removeEventListener('visibilitychange', onVisibility)
    }
    // `registryNonce` restarts the poll: a plugin installed while this window is open brings new cells,
    // and making the user wait for the slow tick would read as "the install did nothing".
  }, [load, registryNonce])

  const now = Date.parse(data?.generated_at ?? '') || Date.now()
  // Counting basis = server-side enabled cells (cells hidden locally by "Customize" are a display preference
  // only; the header count follows the wall's truth).
  const enabled = (data?.cells ?? []).filter((c) => c.enabled)
  const hidden = customize?.prefs.hidden ?? []
  const hiddenSet = new Set(hidden)
  const layoutMap = customize?.prefs.layout ?? {}
  const orderList = customize?.prefs.order ?? []
  const folderList = customize?.prefs.folders ?? []
  const isPristineWall =
    Object.keys(layoutMap).length === 0 &&
    orderList.length === 0 &&
    folderList.length === 0 &&
    hidden.length === 0
  const whitelistIds = new Set([...Object.keys(layoutMap), ...orderList])
  const isDefaultPristineCell = (id: string) =>
    id.startsWith('vitals.') || id.startsWith('cron.')
  const isOnDesktop = (id: string, kind: 'cell' | 'icon' = 'cell') => {
    if (hiddenSet.has(id)) return false
    if (!isPristineWall) return whitelistIds.has(id)
    return kind === 'icon' || isDefaultPristineCell(id)
  }
  /**
   * First paint, before `/api/dashboard/cells` has answered: the wall is drawn from the preferences
   * alone (see `previewCellsOf`) — real blocks, real card boxes, skeleton inside each card. Refreshes
   * after that keep the last data on screen instead, so this is only ever the *first* frame's shape.
   */
  const previewOnly = !data && loading
  const previewCells = previewOnly ? previewCellsOf(layoutMap, orderList, hiddenSet) : []
  const previewSet = new Set(previewCells.map((c) => c.id))
  /** Whitelisted cells on the desktop (folders only hold icons, they never affect cells) */
  const cells = previewOnly ? previewCells : enabled.filter((c) => isOnDesktop(c.id, 'cell'))
  // "Not ok or not fresh" counts as abnormal (contract §3.3); the header is the only place that reports it.
  const abnormal = cells.filter((c) => !c.pending && c.status !== 'ok').length
  const shownCount = cells.length

  /** Span: per-cell preference > default 6×2 */
  const spanOf = (c: Cell): CardSpan => {
    const size = customize?.prefs.sizes[c.id] ?? DEFAULT_CELL_SPAN
    return size === 'sm' ? 'md' : size
  }

  /**
   * Default grid footprint `(w, h)` by card content (12-column base × 80px rows).
   * Explicit `sizes` declarations still win when present; otherwise:
   * - pure status/link card (no blocks, no detail, no trend) → 2×1
   * - metric / bookmark-list card (1–3 blocks or detail) → 3×2
   * - trend card or >= 4 blocks or embed → 6×2
   */
  const boxOf = (c: Cell): { w: number; h: number } => {
    const declared = customize?.prefs.sizes[c.id]
    if (declared === 'sm') return { w: 2, h: 1 }
    if (declared === 'md') return { w: 6, h: 2 }
    if (declared === 'lg') return { w: 6, h: 4 }
    if (declared === 'full') return { w: 12, h: 2 }
    if (c.variant === 'icon') return { w: 1, h: 1 }
    if (c.embed) return { w: 6, h: 2 }
    const blocks = c.blocks ?? []
    const detail = c.detail ?? []
    const hasTrend = (history[c.id]?.v.length ?? 0) >= 3
    if (hasTrend || blocks.length >= 4) return { w: 6, h: 2 }
    if (blocks.length > 0 || detail.length > 0 || c.id.startsWith('link.group.')) {
      return { w: 3, h: 2 }
    }
    return { w: 2, h: 1 }
  }

  /** Tool, capsule and bookmark icon tiles */
  const iconTiles: IconTileData[] = [
    ...tools
      .filter((t) => t.id !== 'dashboard')
      .map<IconTileData>((t) => ({
        id: `tool:${t.id}`,
        name: t.name,
        icon: t.app_icon || t.icon || 'plugin',
        href: `/apps/${t.id}`,
        kind: 'app' as const,
        description: (t.description || '').trim(),
      })),
    ...vaultCapsules.map<IconTileData>((a) => ({
      id: `app:${a.relpath}`,
      name: vaultCapsuleTitle(a),
      icon: a.icon?.trim() || 'capsule',
      href: a.url,
      kind: 'capsule' as const,
      description: vaultCapsuleDescription(a),
    })),
    ...bookmarks.map<IconTileData>((b) => {
      const href = pickBookmarkHref(b)
      const iconRaw = (b.icon || '').trim()
      const icon = /^(data:|https?:|\/|\.\/)/.test(iconRaw)
        ? iconRaw
        : apiUrl(`/api/links/favicon/${encodeURIComponent(b.id)}?v=6`)
      return {
        id: `bookmark:${b.id}`,
        name: b.title,
        icon,
        href,
        kind: 'bookmark' as const,
        description: (b.description || '').trim() || bookmarkHostname(href || b.href),
        abbr: b.abbr || '',
      }
    }),
  ]
  /** Icon folders stay fixed at 1×1; app/capsule icons and bookmarks can be resized like cards. */
  const folders = customize?.prefs.folders ?? []
  const iconById = new Map(iconTiles.map((i) => [i.id, i]))
  const folderById = new Map(folders.map((f) => [folderTileId(f.id), f]))
  const memberSet = new Set(folders.flatMap((f) => f.memberIds))
  /** Visible icons participate in desktop layout; folder members are represented by their folder tile */
  const visibleIconIds = iconTiles
    .filter((i) => isOnDesktop(i.id, 'icon') && !memberSet.has(i.id))
    .map((i) => i.id)
  const folderIds = folders.map((f) => folderTileId(f.id))
  // Only icon folders stay locked to 1×1; app/capsule icons and bookmarks are resizable cards.
  const fixedIds = [...folderIds]

  /**
   * Groups and **declared membership** (`wall.yaml`'s `cells[].group`, merged into `prefs.groups`).
   * Membership is needed before placement: a card that declares a group but has no coordinates yet must
   * be placed *inside* that group.
   */
  const groups = customize?.prefs.groups ?? {}
  const allRegions = customize?.prefs.regions ?? []
  /** Nothing to preview at all (first run / cleared wall): the placeholder cards are the whole wall */
  const noWallToPreview =
    Object.keys(layoutMap).length === 0 && orderList.length === 0 && allRegions.length === 0
  /** Folded groups: their cards stay where they are but are **not drawn** (and their rows are freed) */
  const collapsedIds = new Set(allRegions.filter((r) => r.collapsed).map((r) => r.id))
  const foldedMembers = new Set(
    Object.entries(groups)
      .filter(([, rid]) => collapsedIds.has(rid))
      .map(([cid]) => cid),
  )

  // —— Phase C: one page = one screen (measured: shrink row height, and fall back to in-page scrolling when full) ——
  // Rows and row height derive from the viewport: available height = viewport − (header / page dots / page padding).
  const [viewportH, setViewportH] = useState(() => window.innerHeight)
  useEffect(() => {
    const onResize = () => setViewportH(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const chromeH = 320
  const availH = Math.max(420, viewportH - chromeH)
  /**
   * Page capacity (rows). Row height is fixed, so the only question is how many rows a page holds:
   *
   *  - `pageMode: fixed` (phone home screen) — `pageRows` when the wall pins one (capacity then
   *    survives resizing: cards stop jumping pages when the window changes), otherwise as many as the
   *    window fits. A page that still overflows spills into the next page (`fitPages`), never squashes.
   *  - `pageMode: free` — the page has **no height limit** and grows with its content (the tool page's
   *    content area is the scroller); `FREE_ROWS` is just a finite stand-in so the packers can iterate.
   */
  const NAV_H = 44
  /** "As many rows as fit" = the window minus the page switcher, so `auto` never cuts a row off. */
  const autoRows = Math.max(
    4, Math.min(12, Math.floor((availH - NAV_H + GRID_GAP) / (ROW_PX + GRID_GAP))),
  )
  const pinnedRows = customize?.prefs.pageRows ?? 0
  const freeMode = (customize?.prefs.pageMode ?? 'free') === 'free'
  const rowsPerPage = freeMode ? FREE_ROWS : pinnedRows > 0 ? pinnedRows : autoRows
  /**
   * Rows used when **placing** a card that nobody has placed yet. With a single long page (`free`
   * mode and no extra declared pages — the navigation-page default) placement is unbounded too, so
   * every unplaced card lands on page 0 and the page just scrolls. Only when the user declared more
   * pages does placement keep following the window, so unplaced cards do not all pile onto page 0.
   */
  const declaredPages = customize?.prefs.pages.length ?? 0
  const placementRows = freeMode && declaredPages <= 1 ? FREE_ROWS : freeMode ? autoRows : rowsPerPage
  /** Content height of a full page (fixed mode); free mode has no height at all — it grows freely */
  const pageHeight = rowsPerPage * ROW_PX + (rowsPerPage - 1) * GRID_GAP
  const navPos = customize?.prefs.pageNav ?? 'bottom'
  const navAlign = customize?.prefs.pageNavAlign ?? 'center'
  const pageLabel = customize?.prefs.pageLabel ?? 'number'
  const rowHeight = ROW_PX

  /**
   * Default placement (ids nobody dragged use this): icons → folders → things to do →
   * state to know. Icons/folders are 1×1 slots in the same paging grid as cells. `zone/order` is
   * only metadata for this order (D7); visual zone headers are no longer rendered.
   */
  const packOrder: PackerItem[] = (() => {
    const zoneOrder = (zone: Cell['zone']) =>
      cells
        .filter((c) => c.zone === zone)
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    const order: PackerItem[] = []
    for (const id of visibleIconIds) order.push({ id, tier: 'sm' })
    for (const id of folderIds) order.push({ id, tier: 'sm' })
    for (const zone of ['todo', 'status'] as const) {
      for (const c of zoneOrder(zone)) {
        order.push({ id: c.id, tier: spanOf(c), box: boxOf(c) })
      }
    }
    // `cells:` in wall.yaml is a hand-curated wall order (homepage's services list): listed ids come
    // first in that order, everything else keeps the natural registry order. Icons and folders are
    // **exempt** — they never appear in that list, and sorting them along with cells shoved every app
    // icon behind 36 service cards (measured: icons landed on page 4 of a 7-page wall). Dragged items
    // ignore all of this anyway: a stored layout entry is explicit intent.
    const fileOrder = customize?.prefs.order ?? []
    if (fileOrder.length > 0) {
      const rank = new Map(fileOrder.map((id, index) => [id, index] as const))
      const pinned = order.filter((item) => isIconId(item.id))
      const cellsOnly = order.filter((item) => !isIconId(item.id))
      cellsOnly.sort((a, b) => {
        const ra = rank.get(a.id)
        const rb = rank.get(b.id)
        if (ra === undefined && rb === undefined) return 0
        if (ra === undefined) return 1
        if (rb === undefined) return -1
        return ra - rb
      })
      return [...pinned, ...cellsOnly]
    }
    return order
  })()
  /**
   * Placement: what the user dragged wins, and **only** the rest is auto-placed — into the first free
   * slot, not by a separate shelf pass. Packing everything (including ids that already have stored
   * coordinates) made those phantom placements swallow page capacity and pushed the few genuinely
   * unplaced cells (an RSS feed) onto page 8 of a 7-page wall.
   */
  const explicitLayout = customize?.prefs.layout ?? {}
  const mergedLayout: Record<string, WallLayoutEntry> = { ...explicitLayout }
  for (const item of packOrder) {
    if (mergedLayout[item.id]) continue
    const box = item.box ?? tierBox(item.tier)
    // A declared member with no coordinates yet goes **inside its group** — that is what declaring the
    // group means. `cells: [{id: svc.x, group: tools}]` in wall.yaml is enough to place it there.
    const ownerId = groups[item.id]
    const owner = ownerId ? allRegions.find((r) => r.id === ownerId) : undefined
    if (owner) {
      // Coordinates are group-local, so the free-slot search runs on that group's own cards only — the
      // block is the world, and the page's other blocks cannot make a cell look taken.
      const span = Math.max(1, Math.min(owner.span ?? BASE_COLS, BASE_COLS))
      const w = Math.min(box.w, span)
      const h = box.h
      const taken = Object.entries(mergedLayout)
        .filter(([id]) => groups[id] === owner.id && !foldedMembers.has(id))
        .map(([, e]) => e)
      const slot = findFreeSlot(taken, w, h, span, placementRows, owner.page)
      mergedLayout[item.id] = { ...slot, page: owner.page, w, h }
      continue
    }
    // Loose cards: they are placed on the page itself, and a group's box is **not** an obstacle — a
    // widget nobody placed should not be dropped into a group it was never part of, and a group must
    // never eat the page's capacity either. The page grid is the only thing that matters here.
    const occupied = Object.entries(mergedLayout)
      .filter(([id]) => !foldedMembers.has(id) && !groups[id])
      .map(([, entry]) => entry)
    mergedLayout[item.id] = findFreeSlot(occupied, box.w, box.h, BASE_COLS, placementRows)
  }
  // Stale or hand-edited entries must not resurrect a larger icon/folder footprint.
  for (const id of fixedIds) {
    const entry = mergedLayout[id]
    if (entry) mergedLayout[id] = fixedIconEntry(entry)
  }
  /**
   * Overflow handling is for **loose cards only**.
   *
   * `fitPages` settles overlaps and spills what no longer fits a page — on **page** coordinates. A
   * grouped card's coordinates are local to its group, so feeding them in made cards of *different*
   * groups look like they were sitting on top of each other: it dutifully shrank every height down to
   * one row (measured: the live wall lost every 6×2 card, `svc.adguard-home` came back as `6×1`) and
   * then reshuffled the block. A group's cards are settled by `settleGroup` inside their own block,
   * where the coordinates actually mean something, so they are passed through untouched.
   */
  const looseLayout: Record<string, WallLayoutEntry> = {}
  for (const [id, entry] of Object.entries(mergedLayout)) if (!groups[id]) looseLayout[id] = entry
  const fittedLoose = fitPages(looseLayout, freeMode ? FREE_ROWS : rowsPerPage)
  const fittedLayout: Record<string, WallLayoutEntry> = { ...mergedLayout, ...fittedLoose }
  /** `compact` floats cards up inside their group; `free` leaves them where they were put. */
  const packing = customize?.prefs.packing ?? 'compact'
  /** Every card in the shape the group planner reads: which block, and where inside it. */
  // Column count breaks on the **viewport**, not the container width (same ruler as bento.css media queries:
  // ≥1024 twelve columns / ≥640 six / narrower three — the container loses 256px to the sidebar, and breaking
  // on it would drop a column tier)
  const { width, containerRef, mounted: widthReady } = useContainerWidth()
  const [viewportW, setViewportW] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = () => setViewportW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const cols = viewportW >= 1024 ? BASE_COLS : viewportW >= 640 ? TABLET_COLS : PHONE_COLS

  /** One paged grid: cells + freely placeable icons/folders (the latter locked to 1×1) */
  const items = visibleItems({
    entries: fittedLayout,
    hidden,
    folders,
    cells,
    icons: iconTiles,
    cols,
    rows: rowsPerPage,
    // coordinates are group-local: the page's column count is the wrong ruler for them
    local: true,
  })

  // Page count: at least what the layout needs, and at least what `pages:` in wall.yaml declares
  // (a named empty page is a reserved slot, not a bug).
  const pageCount = Math.max(
    items.reduce((n, it) => Math.max(n, it.entry.page + 1), 1),
    customize?.prefs.pages.length ?? 0,
  )
  /** Page name from `pages:` (empty = unnamed, the dot shows its number only) */
  const pageName = (index: number): string => (customize?.prefs.pages[index] ?? '').trim()
  const pageOptions = Array.from({ length: pageCount }, (_, index) => ({
    page: index,
    label: pageName(index) || t('dashboard.pages.newName', { page: index + 1 }),
  }))
  const [page, setPage] = useState(0)
  // Clamp the page number when pages disappear (cells hidden / folder dissolved)
  useEffect(() => {
    setPage((p) => Math.min(p, pageCount - 1))
  }, [pageCount])
  const pageItems = items.filter((it) => it.entry.page === page && !foldedMembers.has(it.id))

  // —— Groups: each one is a **container** on the page grid (see `wallGroups.ts`) ——
  /**
   * This page's groups, in document order. A group has no position: it spans `span` of the page's 12
   * columns, its height is its contents, and two groups share a line when their spans add up. There is
   * deliberately nothing here that could disagree with the cards — that whole class of bug came from
   * keeping a frame rectangle and a card rectangle in sync.
   */
  const pageGroups = useMemo<WallGroup[]>(
    () =>
      allRegions
        .filter((r) => r.page === page)
        .map((r) => ({
          id: r.id,
          name: r.name,
          page: r.page,
          // Same factor as `colScale` above, so a block's span and its cards are in one ruler. On a
          // phone there is no room for columns at all: every block takes the full width (a `span: 3`
          // group became a third of the screen — 91px — and its cards were unreadable).
          span:
            cols <= PHONE_COLS
              ? cols
              : Math.max(1, Math.min(Math.round(r.span * (cols / BASE_COLS)), cols)),
          collapsed: !!r.collapsed,
        })),
    [allRegions, page, cols],
  )
  /**
   * Where every card sits, in **group-local** coordinates, and how many rows each group needs. One call,
   * one answer: the renderer never re-derives a position (that is how `bandAt`/`foldAt`/`bandTotal`
   * ended up disagreeing with each other).
   */
  /**
   * Keyed on the **content**, not on object identity. `groupEntries` is rebuilt on every render, so a
   * memo keyed on it never hit — and every 3s poll therefore handed the grid a brand-new layout array.
   * React Grid Layout re-syncs on a new array, which moved cards a pixel or two, which re-ran the
   * measurement write, which re-rendered… (measured: a card that never stops moving, so Playwright
   * refuses to click it — "element is not stable").
   */
  const plan = useMemo(() => {
    // —— 这一页的卡片，换算到当前断点的坐标 ——
    // 必须**按页过滤**：`planPage` 只认「哪块、块内哪一格」，卡片没有页码，把所有页的卡片一起喂进去
    // 会让两页的散卡在同一个块里互相挤（实测：第 2 页的链接和图标被第 1 页的卡片顶散成好几行）。
    /**
     * **One scale factor per breakpoint, applied to every horizontal number at once.**
     *
     * Storage is always 12-column base units; the page draws `cols` columns. Scaling the group's span but
     * not its cards' columns mixes two rulers inside one grid: at the tablet breakpoint a `span: 9` group
     * became 5 columns while its cards stayed at `x: 6, w: 3`, so they no longer fitted and every one of
     * them was pushed to its own row — the 开发工具 group drew as three cards with big holes under them
     * (reported from a 764px window). Scaling both by the same factor, and resolving the rounding in
     * `settleGroup`, keeps a block self-consistent at every width.
     */
    const colScale = cols / BASE_COLS
    const scaleX = (v: number) => Math.max(1, Math.round(v * colScale))
    /**
     * Columns a card's own block has at this breakpoint — a card cannot be wider than its world. Must match
     * the rule `pageGroups` uses below (`span` on a phone, scaled span otherwise), or a card is sized
     * against a width its block does not have (measured: the 下载 & 网络 group drew its four cards side by
     * side inside a one-column block).
     */
    const blockColsAt = (span: number): number =>
      cols <= PHONE_COLS
        ? cols
        : Math.max(1, Math.min(Math.round(span * colScale), cols))
    const groupColsOf = (owner: { span?: number } | undefined): number =>
      owner ? blockColsAt(owner.span ?? BASE_COLS) : cols
    const entries: Record<string, GroupEntry> = {}
    for (const [id, entry] of Object.entries(fittedLayout)) {
      // **按页过滤**：`planPage` 只认「哪块、块内哪一格」，卡片本身没有页码；把两页的卡片一起喂进去
      // 会让它们在同一个块里互相挤（实测：第 2 页的链接和图标被第 1 页的卡片顶散成好几行）。
      if (entry.page !== page) continue
      const rid = groups[id]
      const owner = rid ? allRegions.find((r) => r.id === rid) : undefined
      // A card whose group is on another page (or gone) is drawn as loose rather than vanishing.
      const blockCols = groupColsOf(owner)
      // On a phone the page has three columns, and scaling a 3-of-12 card into that ruler leaves it ~90px
      // wide with its title truncated to "Do…" (measured at 390px). Below the tablet breakpoint every card
      // takes its block's full width and the block simply stacks — the same thing the wall did before, and
      // the only arrangement where the text is readable.
      // Icons and folders are 1×1 **by contract** (the grid locks them), so a phone's "full block width"
      // rule must not apply to them: stretching an icon to three columns and then clamping it back to one
      // left it on top of its neighbour (measured: CouchDB and the 服务 icon drew on the same cell).
      const itemKind = items.find((it) => it.id === id)?.kind
      // 1×1 icons (app/capsule/bookmark) and folders keep their icon-slot geometry on narrow screens;
      // icons resized wider than 1×1 adapt like cards.
      const tinyIcon = (itemKind === 'icon' || itemKind === 'bookmark') && entry.w <= 1 && entry.h <= 1
      const fixed = itemKind === 'folder' || tinyIcon
      const phone = !fixed && cols <= PHONE_COLS
      /**
       * Width at a narrow breakpoint, **tiled to the block**: a 6-column group becomes 3 page columns on a
       * tablet, and a 3-of-12 card scales to 2 — one 2-wide card in a 3-wide block leaves a column empty on
       * every row. Rounding the width to a value that divides the block (3 → full width, 6 → 2 each) makes
       * the rows fill and keeps every card in a group the same size.
       */
      const tiled = (() => {
        if (fixed) return entry.w
        if (phone) return blockCols
        const want = Math.max(1, Math.min(scaleX(entry.w), blockCols))
        const perRow = Math.max(1, Math.floor(blockCols / want))
        return Math.max(1, Math.floor(blockCols / perRow))
      })()
      entries[id] = {
        id,
        group: owner && owner.page === entry.page ? owner.id : null,
        x: phone ? 0 : fixed ? entry.x : Math.round(entry.x * colScale),
        y: entry.y,
        w: tiled,
        h: entry.h,
      }
    }
    return planPage(pageGroups, entries, page, {
      compact: packing === 'compact',
      cols,
      // 窄断点上的坐标是缩放出来的派生视图：整块按列表重排，每行都从左边开始
      reflow: cols !== BASE_COLS,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fittedLayout, groups, allRegions, pageGroups, page, packing, cols])
  /** Rows a group needs; a folded group is a 40px bar, which the CSS handles — the model still reports rows. */
  const rowsOf = (blockId: string): number => plan.rows.get(blockId) ?? 1
  /** Cards of one block, already settled (group-local coordinates) */
  const membersOf = (blockId: string): GroupEntry[] => plan.members.get(blockId) ?? []

  /**
   * Pager height. A **fixed** page is a canvas of one size, like a phone home screen: a page holding
   * three rows and a page holding five occupy the same box, so the switcher does not jump up and down
   * while flipping. A **long** page gets no box at all — it grows with its content and the tool page's
   * content area is the only scroller.
   *
   * The group blocks are laid out by CSS (their height is their contents), so this box only needs to
   * reserve the room a *fixed* page should have; it is no longer arithmetic over bands and folds.
   */
  const pagerMaxH = Math.max(pageHeight, availH - NAV_H)
  const pagerStyle = freeMode
    ? undefined
    : {
        minHeight: pageHeight,
        maxHeight: pagerMaxH,
        overflowY: (pageHeight > pagerMaxH ? 'auto' : 'hidden') as 'auto' | 'hidden',
      }

  /** The group a card is declared to be in — only when that group is on this page */
  const regionIdOf = (id: string): string => {
    const rid = groups[id]
    return rid && pageGroups.some((g) => g.id === rid) ? rid : ''
  }

  /**
   * Membership is decided **at drop time, from geometry, once**: landing inside a group's box joins it,
   * landing outside leaves it. After that it is state (`cells[].group`), so compaction or a hand edit can
   * never move a card in or out of a group behind the user's back. Returns null when nothing changed.
   */
  const groupsAfterDrop = (
    id: string,
    point: { x: number; y: number },
    page: number,
  ): Record<string, string> | null => {
    // The blocks' rectangles come from the DOM: they are what the user actually dropped onto, not a
    // stored box that could be stale. A drop outside every block means "leave the group".
    const blocks = [...(pagerRef.current?.querySelectorAll<HTMLElement>('[data-wall-region]') ?? [])]
      .map((el) => ({ id: el.dataset.wallRegion ?? '', r: el.getBoundingClientRect() }))
      .filter(({ id }) => id && (pageGroups.find((g) => g.id === id)?.page ?? -1) === page)
      .map(({ id, r }) => ({
        id,
        rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
      }))
    const hit = regionOf(blocks, point)
    const cur = groups[id]
    if ((hit?.id ?? '') === (cur ?? '')) return null
    const next = { ...groups }
    if (hit) next[id] = hit.id
    else delete next[id]
    return next
  }

  /** The card being dragged (compaction pauses mid-drag so a drop position can be read) */
  const [, setDraggingId] = useState<string | null>(null)

  const [renamingRegion, setRenamingRegion] = useState<string | null>(null)

  /** Group drag reorder (edit mode): source and current drop target */
  const [dragRegion, setDragRegion] = useState<string | null>(null)
  const [dragOverRegion, setDragOverRegion] = useState<string | null>(null)

  /** A new group starts at half the page and grows with whatever is dropped into it. */
  const addRegion = () => {
    if (!customize) return
    const id = `rg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    customize.onRegions([
      ...allRegions,
      { id, name: '', page, span: Math.max(1, Math.min(6, cols)) },
    ])
  }

  const removeRegion = (id: string) => {
    if (!customize) return
    // Cards are **not** removed with the frame: deleting a group must never delete what is in it. What
    // goes away is the membership — otherwise the file would keep pointing at a frame nobody can see.
    const orphaned = Object.entries(groups).filter(([, rid]) => rid === id)
    customize.onRegions(allRegions.filter((r) => r.id !== id))
    if (orphaned.length > 0) {
      const next = { ...groups }
      for (const [cid] of orphaned) delete next[cid]
      customize.onGroups(next)
    }
  }

  /** Fold / unfold a group: the folded rows are freed in the **renderer** (see `collapseShift`) */
  const toggleRegion = (id: string) => {
    if (!customize) return
    customize.onRegions(
      allRegions.map((r) => (r.id === id ? { ...r, collapsed: !r.collapsed } : r)),
    )
  }

  const renameRegion = (id: string, name: string) => {
    setRenamingRegion(null)
    if (!customize) return
    const clean = name.trim().slice(0, 24)
    const current = allRegions.find((r) => r.id === id)
    if (!current || current.name === clean) return
    customize.onRegions(allRegions.map((r) => (r.id === id ? { ...r, name: clean } : r)))
  }

  /** Same-page group order follows the page order in `regions` (and in wall.yaml's `regions:` list). */
  const reorderRegion = (sourceId: string, targetId: string) => {
    if (!customize || sourceId === targetId) return
    const next = reorderRegions(allRegions, sourceId, targetId)
    if (next.every((r, index) => r.id === allRegions[index]?.id)) return
    customize.onRegions(next)
  }

  const moveRegionStep = (id: string, dir: -1 | 1) => {
    const siblings = allRegions.filter((r) => r.page === page)
    const index = siblings.findIndex((r) => r.id === id)
    const neighbor = index >= 0 ? siblings[index + dir] : undefined
    if (neighbor) reorderRegion(id, neighbor.id)
  }

  const startRegionDrag = (id: string, e: ReactDragEvent<HTMLElement>) => {
    if (!customize || !editMode) return
    e.stopPropagation()
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
    setDragRegion(id)
    setDragOverRegion(null)
  }

  const overRegion = (id: string, e: ReactDragEvent<HTMLElement>) => {
    if (!dragRegion || dragRegion === id) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dragOverRegion !== id) setDragOverRegion(id)
  }

  const leaveRegion = (id: string) => {
    setDragOverRegion((current) => (current === id ? null : current))
  }

  const dropOnRegion = (id: string, e: ReactDragEvent<HTMLElement>) => {
    const sourceId = e.dataTransfer?.getData('text/plain') || dragRegion
    if (!sourceId) return
    e.preventDefault()
    e.stopPropagation()
    if (sourceId !== id) reorderRegion(sourceId, id)
    setDragRegion(null)
    setDragOverRegion(null)
  }

  const endRegionDrag = () => {
    setDragRegion(null)
    setDragOverRegion(null)
  }

  const moveRegionToPage = (id: string, targetPage: number) => {
    if (!customize) return
    setDragRegion(null)
    setDragOverRegion(null)
    customize.onMoveRegionPage(id, targetPage)
  }

  /**
   * One card's DOM. Shared by every block, so a card looks and behaves the same whether it sits in a
   * group or loose on the page. The only per-block thing is `data-region`, which is the declaration.
   */
  const renderWallItem = (it: VisibleItem): ReactNode => {
    const cell = it.kind === 'cell' ? cellById.get(it.id) : undefined
    const icon = it.kind === 'icon' || it.kind === 'bookmark' ? iconById.get(it.id) : undefined
    const folder = it.kind === 'folder' ? (it.folder ?? folderById.get(it.id)) : undefined
    /** First paint: this box is a stand-in, so it draws a skeleton instead of a card the data cannot fill yet */
    const preview = previewSet.has(it.id)
    const e = it.entry
    return (
      <div
        key={it.id}
        data-wall-item={it.id}
        data-item-kind={it.kind}
        data-preview={preview ? '1' : undefined}
        data-entry={`${e.page},${e.x},${e.y},${e.w},${e.h}`}
        data-region={regionIdOf(it.id) || undefined}
        data-locate-flash={locateFlashId === it.id ? '1' : undefined}
        className="relative h-full"
      >
        {/* A stand-in is not a card: no remove handle, no size menu — it has nothing to act on yet */}
        {editMode && !preview && it.kind !== 'folder' && (
          <button
            type="button"
            className="bento-remove-handle"
            data-remove-handle={it.id}
            title={t('dashboard.removeToLibrary')}
            aria-label={t('dashboard.removeToLibraryAria', { id: it.id })}
            onClick={(ev) => {
              ev.preventDefault()
              ev.stopPropagation()
              removeToLibrary(it.id)
            }}
          >
            <Icon name="close" size={13} />
          </button>
        )}
        {editMode && !preview && it.kind !== 'folder' && (
          <button
            type="button"
            className="bento-size-handle"
            data-size-menu={it.id}
            aria-expanded={sizeMenu?.id === it.id}
            title={t('dashboard.size.title', { w: e.w, h: e.h })}
            aria-label={t('dashboard.size.aria', { id: it.id })}
            onClick={(ev) => {
              ev.preventDefault()
              ev.stopPropagation()
              if (sizeMenu?.id === it.id) {
                setSizeMenu(null)
                return
              }
              const r = ev.currentTarget.getBoundingClientRect()
              setSizeMenu({
                id: it.id,
                x: Math.max(8, Math.min(r.right - 132, window.innerWidth - 148)),
                y: Math.min(r.bottom + 4, window.innerHeight - 180),
              })
            }}
          >
            <Icon name="resize" size={13} />
          </button>
        )}
        {cell && !preview && (
          <CellCard
            cell={cell}
            toolIcon={owningToolIcon(cell, toolIconMap)}
            now={now}
            span={spanOf(cell)}
            box={{ w: e.w, h: e.h }}
            editMode={editMode}
            onNatural={(px) => noteNatural(cell.id, px)}
            measureToken={measureToken}
            series={history[cell.id]}
            onMutate={scheduleMutateRefresh}
          />
        )}
        {cell && preview && <Card id={cell.id} span={spanOf(cell)} loading />}
        {icon && it.kind === 'bookmark' && (
          <BookmarkTile item={icon} box={{ w: e.w, h: e.h }} editMode={editMode} />
        )}
        {icon && it.kind === 'icon' && (
          <IconTile
            item={icon}
            box={{ w: e.w, h: e.h }}
            onOpenTool={onOpenTool}
            editMode={editMode}
          />
        )}
        {folder && (
          <FolderTile
            folder={folder}
            members={folderMembersOf(folder)}
            span="sm"
            onOpen={() => setOpenFolderId(folder.id)}
            editMode={editMode}
          />
        )}
      </div>
    )
  }

  /**
   * Resize a group: drag its corner to change how many columns it spans. There is no height to drag —
   * a group is exactly as tall as its cards, which is what makes the frame and its contents impossible
   * to disagree. (Vertical size is therefore not a user setting any more; adding cards grows the group.)
   */
  const startGroupResize = (e: ReactPointerEvent, group: WallGroup) => {
    if (!customize) return
    e.preventDefault()
    e.stopPropagation()
    const colW = width > 0 ? (width - (cols - 1) * GRID_GAP) / cols : 0
    const stepX = colW + GRID_GAP
    if (stepX <= 0) return
    const startX = e.clientX
    const startSpan = group.span
    let last = startSpan
    const onMove = (ev: PointerEvent) => {
      const d = Math.round((ev.clientX - startX) / stepX)
      const span = Math.max(1, Math.min(cols, startSpan + d))
      if (span === last) return
      last = span
      customize.onRegions(
        allRegions.map((r) => (r.id === group.id ? { ...r, span } : r)),
      )
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /**
   * RGL layout for **one block**: cards at their settled group-local coordinates. `cols` is the block's
   * own width, so a 6-column group's cards can never reference a column the group does not have — that
   * is what makes the container model hold at the grid level too, not just in the model.
   */
  /**
   * —— Content-adaptive height (P3) ——
   * Each card reports the height its content naturally needs (`Card.onNatural`), which is converted into
   * rows and written back into the layout. Cells the user resized by hand or via a size preset (a value in
   * `prefs.sizes[id]`) are left alone — that is explicit intent. The cap is `rowsPerPage - y`: cells may only
   * grow downward, never push the block to the top of the page (otherwise every refresh would jump).
   */
  const [measureToken, setMeasureToken] = useState(0)
  const measured = useRef(new Map<string, number>())
  const flushRef = useRef<() => void>(() => {})
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  flushRef.current = () => {
    if (!customize) return
    const changed: Record<string, WallLayoutEntry> = {}
    let any = false
    for (const [id, px] of measured.current) {
      const cur = mergedLayout[id]
      if (!cur) continue
      const min = minBox('cell').minH
      const want = rowsForContent(px, rowsPerPage, min)
      // Grow only into space that is actually free: `fitPages` spills a card that no longer fits the
      // page, and `freeHeightBelow` stops it from growing into a neighbour.
      const room = freeHeightBelow(fittedLayout, id, rowsPerPage)
      // Grow only, never shrink: the stored height is what the user (or the migrator) chose — a card
      // that cannot grow keeps its height and scrolls its body (`has-more` fade), which is the card's
      // designed overflow behaviour. Shrinking here is what clipped half the wall.
      const h = Math.max(cur.h, Math.min(want, room))
      if (h === cur.h) continue
      changed[id] = { ...cur, h }
      any = true
    }
    if (!any) return
    // Write in one pass: writing only the changed ones would leave untouched rows at the old row height (visible stacking in free mode)
    customize.onLayout({ ...customize.prefs.layout, ...changed })
  }
  /** Switch a cell back to "height follows content": drop its size preference, then re-measure it */
  const useAutoHeight = (id: string) => {
    if (!customize) return
    const kind = items.find((it) => it.id === id)?.kind ?? (isIconId(id) ? 'icon' : 'cell')
    if (kind !== 'cell') return
    customize.onSize(id, null)
    measured.current.delete(id)
    setMeasureToken((t) => t + 1)
  }

  /** Natural height reported by a card: debounced and flushed together, so each card does not write storage separately */
  const noteNatural = (id: string, px: number) => {
    if (!customize) return
    if (customize.prefs.sizes[id]) return
    const prev = measured.current.get(id)
    if (prev !== undefined && Math.abs(prev - px) < 2) return
    measured.current.set(id, px)
    if (flushTimer.current) return
    flushTimer.current = setTimeout(() => {
      flushTimer.current = null
      flushRef.current()
    }, 120)
  }
  useEffect(() => () => {
    if (flushTimer.current) clearTimeout(flushTimer.current)
  }, [])

  /** Edit mode = a separate desktop edit mode (handles/remove/library all read it), unrelated to the "Customize" popover */
  const editMode = customize?.editMode ?? false
  // Collapse the size menu and inline rename when leaving edit mode
  useEffect(() => {
    if (!editMode) {
      setSizeMenu(null)
      setRenamingPage(null)
      setDragRegion(null)
      setDragOverRegion(null)
    }
  }, [editMode])
  // ————————————————— phase C interactions ————————————————————————

  const cellById = new Map(cells.map((c) => [c.id, c]))

  /** Edit drawer (component library + appearance/layout) is open whenever edit mode is active */
  const libraryOpen = editMode
  /** Drag-and-drop reorder of page dots (edit mode) */
  const [dragPage, setDragPage] = useState<number | null>(null)
  const [renamingPage, setRenamingPage] = useState<{ index: number; value: string } | null>(null)

  /** Size menu (P2): the item whose preset menu is open + viewport coordinates (fixed, so the grid cannot clip it) */
  const [sizeMenu, setSizeMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [locateFlashId, setLocateFlashId] = useState<string | null>(null)

  /**
   * The only entry point for resizing: **the size writes both `sizes` and `layout`**.
   *
   * Writing `sizes` alone is not enough — `prefs.layout` wins inside `mergedLayout` when rendering, so a
   * cell that had been dragged (has a layout entry) would show "changed" in the menu while the wall did
   * not move at all (an old bug). The stored w/h are **12-column base** tiers, not clamped to the current
   * column count (see SIZE_PRESETS).
   */
  const applyBox = (id: string, rawW: number, rawH: number) => {
    if (!customize) return
    const kind = items.find((it) => it.id === id)?.kind ?? (isIconId(id) ? 'icon' : 'cell')
    if (kind !== 'cell' && kind !== 'bookmark' && kind !== 'icon') return
    const w = Math.max(1, Math.min(BASE_COLS, Math.round(rawW)))
    const h = Math.max(1, Math.min(8, Math.round(rawH)))
    // Only cells carry a `sizes` tier (written into wall.yaml's cells list); resizable bookmark cards
    // keep their geometry in layout only.
    if (kind === 'cell') customize.onSize(id, tierOf(w, h) as CardSize)
    const cur = mergedLayout[id]
    if (!cur) return
    customize.onLayout(
      { ...customize.prefs.layout, [id]: clampEntry({ ...cur, w, h }, BASE_COLS, rowsPerPage) },
    )
  }

  /**
   * Persist a free resize (P2): same path as dragging — freeze the whole page's coordinates first, then write once.
   * The final w/h are also rounded to the nearest tier and written back to `sizes`, otherwise the size menu in
   * "Customize" would keep lying.
   */
  const handleResizeStop = (
    _blockId: string,
    layout: Layout,
    _oldItem: LayoutItem | null,
    newItem: LayoutItem | null,
  ) => {
    suppressClickUntil.current = Date.now() + 350
    if (!customize) return
    const snapshot: Record<string, WallLayoutEntry> = { ...customize.prefs.layout }
    let settled: WallLayoutEntry | null = null
    for (const li of layout) {
      // On narrow screens write only the changed item: narrow-screen coordinates come from a temporary
      // `reflow`, and writing the whole page back would bake the three-column rearrangement into the
      // 12-column store, so one phone edit would scramble the desktop layout.
      if (cols !== BASE_COLS && newItem && li.i !== newItem.i) continue
      const kind = items.find((it) => it.id === li.i)?.kind ?? 'cell'
      const base = toBaseEntry({ page, x: li.x, y: li.y, w: li.w, h: li.h }, cols, kind)
      snapshot[li.i] = base
      if (newItem && li.i === newItem.i) settled = base
    }
    customize.onLayout(snapshot)
    // Tier rounding must use **12-column base** w/h (on narrow screens li.w uses the 3-column scale, and feeding it to tierOf picks the wrong tier).
    // Fixed 1×1 icons/folders never get a size preference.
    if (newItem && settled) {
      const kind = items.find((it) => it.id === newItem.i)?.kind ?? 'cell'
      if (kind === 'cell') customize.onSize(newItem.i, tierOf(settled.w, settled.h) as CardSize)
    }
  }

  /**
   * Component library = everything **not currently on the desktop**:
   *   * cells that are hidden (`prefs.hidden`) — exactly where "remove to library" puts them;
   *   * icons that sit in no folder (tools / library apps)… conversely, only **unhidden** items count as
   *     being on the desktop, so cells are taken as "enabled and hidden" while icons are taken by "hidden".
   * Anything already on the desktop stays out (the phone's drawer only holds unplaced items).
   *
   * Grouped by app: an app's icon entry and the info cells it produces share one group (icons first).
   * Ownership follows the `tiles` declarations in `/api/plugins` (only the server knows where things come
   * from); it is never guessed from cell ids.
   */
  const libraryItems: LibraryItem[] = (() => {
    const out: LibraryItem[] = []

    // Ownership lookup for tools and modules
    const toolMap = new Map(tools.map((t) => [t.id, t]))
    const vaultMap = new Map(vaultCapsules.map((a) => [`app:${a.relpath}`, a]))

    // Cell → owning app, **following the server declaration** (`tiles` in `GET /api/plugins`,
    // which includes installed plugins and host capabilities).
    const ownerByCell = new Map<string, { appId: string; appName: string; appIcon?: string }>()
    for (const p of plugins) {
      const owner = toolMap.get(p.id)
      const entry = owner
        ? { appId: `tool:${owner.id}`, appName: owner.name, appIcon: owner.icon }
        : { appId: `tool:${p.id}`, appName: p.name, appIcon: p.icon }
      for (const cid of p.tiles ?? []) {
        ownerByCell.set(cid, entry)
      }
    }
    const own = (t: Tool) => ({ appId: `tool:${t.id}`, appName: t.name, appIcon: t.icon })

    const cellAppLookup = (cell: Cell): { appId: string; appName: string; appIcon?: string } => {
      // Host overview cards from buildWallCells() share one localized group instead of raw source prefixes.
      if (cell.id === 'plugins.gateway' || cell.id === 'capsules.library' || cell.id === 'vitals.host') {
        return { appId: 'group:system', appName: t('dashboard.library.systemGroup'), appIcon: 'dashboard' }
      }
      const owner = ownerByCell.get(cell.id)
      if (owner) return owner
      // `source` carries the producer id (`services:...`, `links:group:...`, `rss:...`);
      // fall back to id prefix (`svc.*` -> services, `link.*` -> links) before grouping by prefix.
      const prefix = cell.id.split('.')[0]
      const sourcePrefix = (cell.source || '').split(':')[0]
      const candidates = [sourcePrefix, prefix, prefix === 'svc' ? 'services' : prefix === 'link' ? 'links' : '']
      for (const key of candidates) {
        if (!key) continue
        const match = toolMap.get(key)
        if (match) return own(match)
      }
      return { appId: prefix, appName: prefix, appIcon: cellIcon(cell.id) }
    }

    const onWallPageById = new Map(items.map((it) => [it.id, it.entry.page]))

    // 1. Cell cards (unplaced by default; on-wall ones included with onDesktop metadata for locate mode)
    for (const c of enabled) {
      const meta = cellAppLookup(c)
      const box = boxOf(c)
      const placed = onWallPageById.has(c.id)
      out.push({
        id: c.id,
        title: c.title,
        icon: cellIcon(c.id),
        kind: 'cell',
        appId: meta.appId,
        appName: meta.appName,
        appIcon: meta.appIcon,
        group: meta.appName,
        sizeLabel: `${box.w}×${box.h}`,
        onDesktop: placed,
        pageIndex: onWallPageById.get(c.id) ?? 0,
      })
    }

    // 2. App / tool icon items (on-wall ones marked with onDesktop; folder members excluded)
    for (const i of iconTiles) {
      if (memberSet.has(i.id)) continue
      const placedIcon = onWallPageById.has(i.id)
      const iconPage = onWallPageById.get(i.id) ?? 0
      if (i.kind === 'app') {
        // Plugin/tool app icons all live in one shared group, labelled by app name (no "icon" suffix).
        const tId = i.id.replace(/^tool:/, '')
        const tool = toolMap.get(tId)
        const label = tool?.name ?? i.name
        const groupLabel = t('dashboard.library.appGroup')
        out.push({
          id: i.id,
          title: label,
          icon: i.icon,
          kind: 'icon',
          appId: 'group:apps',
          appName: groupLabel,
          appIcon: 'grid',
          group: groupLabel,
          sizeLabel: '1×1',
          onDesktop: placedIcon,
          pageIndex: iconPage,
        })
      } else if (i.kind === 'bookmark') {
        // Individual web bookmarks stay in the bookmarks group alongside bookmark cards.
        const linksTool = toolMap.get('links')
        const groupLabel = linksTool?.name ?? 'Links'
        out.push({
          id: i.id,
          title: i.name,
          icon: i.icon,
          kind: 'icon',
          appId: 'tool:links',
          appName: groupLabel,
          appIcon: linksTool?.icon ?? 'link',
          group: groupLabel,
          sizeLabel: '1×1',
          onDesktop: placedIcon,
          pageIndex: iconPage,
        })
      } else {
        // Capsule icons share one group; each item shows its own capsule name.
        const a = vaultMap.get(i.id)
        const capsuleName = a ? vaultCapsuleTitle(a) : i.name
        const groupLabel = t('dashboard.library.capsuleGroup')
        out.push({
          id: i.id,
          title: capsuleName,
          icon: i.icon,
          kind: 'icon',
          appId: 'group:capsules',
          appName: groupLabel,
          appIcon: 'capsule',
          group: groupLabel,
          sizeLabel: '1×1',
          onDesktop: placedIcon,
          pageIndex: iconPage,
        })
      }
    }
    return out
  })()

  /**
   * Put an item from the library back on the desktop: **unhide it first**, then find it a free slot.
   *
   * Occupancy uses `items` (already converged to the **current** column count), not `mergedLayout`
   * (12-column base) — mixing the two scales computes stepped, misaligned slots on narrow screens
   * (the same trap as P1). Cells keep their declared size; icons/folders always ask for one 1×1 slot.
   *
   * The search starts on the page the user is **looking at**, not on page 0: a page someone just added
   * is empty by design, and adding there used to drop the card onto the first page with a free slot and
   * flip the wall there — the new page could only be filled by dragging from another page.
   */
  /** Jump to an already-placed item's page on the wall and briefly highlight it (never adds a duplicate). */
  const locateLibraryItem = (id: string) => {
    const target = items.find((it) => it.id === id)
    if (!target) return
    setPage(target.entry.page)
    setLocateFlashId(id)
    window.setTimeout(() => {
      const el = document.querySelector(`[data-wall-item="${CSS.escape(id)}"]`)
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 60)
    window.setTimeout(() => {
      setLocateFlashId((cur) => (cur === id ? null : cur))
    }, 2000)
  }

  const addFromLibrary = (id: string) => {
    if (!customize) return
    // Careful: look up the size among **enabled** cells (before the hidden filter) — the items sitting in the
    // library are exactly the hidden ones, so `cells`/`cellById` do not contain them (measured: a full-width
    // cell came back as 1×1).
    const cellEntry = enabled.find((c) => c.id === id)
    const kind = cellEntry ? 'cell' : id.startsWith('bookmark:') ? 'bookmark' : 'icon'
    const { w, h } = cellEntry ? boxOf(cellEntry) : { w: 1, h: 1 }
    const occupied = items.filter((it) => it.id !== id).map((it) => it.entry)
    const slot = findFreeSlot(occupied, w, h, cols, rowsPerPage, page)
    if (hiddenSet.has(id)) customize.onToggleHidden(id)
    customize.onLayout({
      ...(customize.prefs.layout ?? {}),
      [id]: toBaseEntry(slot, cols, kind),
    })
    // Jump to the page it landed on, so the user sees it was added
    setPage(slot.page)
  }

  /** Move an item off the desktop back into the component library (whitelist removal).
   *
   * Freeze the remaining items' placement first so nothing else reflows, then remove `id` from
   * `layout` (and `order`). Falls back to `onToggleHidden` only if removing `id` would leave
   * both `layout` and `order` completely empty (which would otherwise look like a pristine wall).
   */
  const removeToLibrary = (id: string) => {
    if (!customize) return
    const nextLayout = { ...mergedLayout }
    delete nextLayout[id]
    customize.onLayout(nextLayout)
    // Items declared in `wall.yaml: cells` (`orderList`) are kept in the YAML file by design,
    // so they also need `hidden` to stay off the desktop across `wall.yaml` polls; items only in
    // `layout` are removed directly from the whitelist unless doing so would leave the wall empty.
    const inYamlOrder = orderList.includes(id)
    const wouldBePristine =
      Object.keys(nextLayout).length === 0 && orderList.length === 0 && folderList.length === 0
    if ((inYamlOrder || wouldBePristine) && !hiddenSet.has(id)) {
      customize.onToggleHidden(id)
    }
  }

  /**
   * Drop from the component library **onto the desktop**: convert the drop point into in-page grid coordinates
   * and place it right there. Icons/folders use one fixed 1×1 slot; cells keep their declared size.
   *
   * The math uses the wall container's padding box with the current rowHeight/margin to derive `x/y`, then clamps
   * it to the valid range (columns/rows). Dropping outside the wall (e.g. back onto the drawer) falls back to
   * "find a free slot automatically". It shares one persistence path with click-to-add, so size, hidden and
   * layout are written in exactly one place.
   */
  const dropFromLibrary = (id: string, clientX: number, clientY: number) => {
    if (!customize) return
    const host = containerRef.current
    if (!host) {
      addFromLibrary(id)
      return
    }
    const rect = host.getBoundingClientRect()
    const inside =
      clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
    if (!inside) {
      addFromLibrary(id)
      return
    }
    const cellEntry = enabled.find((c) => c.id === id)
    const kind = cellEntry ? 'cell' : id.startsWith('bookmark:') ? 'bookmark' : 'icon'
    const { w, h } = cellEntry ? boxOf(cellEntry) : { w: 1, h: 1 }
    const colW = (rect.width - (cols - 1) * GRID_GAP) / cols
    const rawX = Math.floor((clientX - rect.left) / (colW + GRID_GAP))
    // The page is now a grid of blocks, so a pixel only means a row **inside the block under the
    // pointer**. Blocks are found by their own rectangles; the drop then becomes that block's local row.
    const hit = [...(pagerRef.current?.querySelectorAll<HTMLElement>('[data-wall-region]') ?? [])]
      .map((el) => ({ id: el.dataset.wallRegion ?? '', r: el.getBoundingClientRect() }))
      .find(({ r }) => clientY >= r.top && clientY <= r.bottom)
    const rawY = Math.max(0, Math.floor(((clientY - (hit?.r.top ?? rect.top)) - GRID_GAP) / (rowHeight + GRID_GAP)))
    const slot: WallLayoutEntry = {
      page,
      x: Math.max(0, Math.min(rawX, cols - Math.min(w, cols))),
      y: Math.max(0, Math.min(rawY, Math.max(0, rowsPerPage - Math.min(h, rowsPerPage)))),
      w: Math.min(w, cols),
      h: Math.min(h, rowsPerPage),
    }
    const placed = toBaseEntry(slot, cols, kind)
    if (hiddenSet.has(id)) customize.onToggleHidden(id)
    customize.onLayout({
      ...(customize.prefs.layout ?? {}),
      [id]: placed,
    })
    const nextGroups = groupsAfterDrop(id, { x: clientX, y: clientY }, page)
    if (nextGroups) customize.onGroups(nextGroups)
  }

  /** Page-dot alert marker: the dot turns red when that page holds an alert cell */
  const pagesWithAlert = new Set(
    items
      .filter((it) => it.kind === 'cell' && (cellById.get(it.id)?.status ?? 'ok') === 'alert')
      .map((it) => it.entry.page),
  )

  const [openFolderId, setOpenFolderId] = useState<string | null>(null)
  const openFolder = folders.find((f) => f.id === openFolderId) ?? null
  const folderMembersOf = (f: WallFolder): IconTileData[] =>
    f.memberIds
      .map((id) => iconById.get(id))
      .filter((m): m is IconTileData => !!m)

  /** All folder changes go through here: when a folder disappears, drop its layout entry (member entries are always kept) */
  const updateFolders = (next: WallFolder[]) => {
    if (!customize) return
    const alive = new Set(next.map((f) => f.id))
    if (next.length !== folders.length || next.some((f, i) => f.id !== folders[i]?.id)) {
      const layout = { ...customize.prefs.layout }
      for (const f of folders) {
        if (!alive.has(f.id)) delete layout[folderTileId(f.id)]
      }
      customize.onLayout(layout)
    }
    customize.onFolders(next)
  }

  // Gesture split: horizontal swipe = page flip (not in edit mode); dragging only starts from the handle (RGL draggableHandle).
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  const handleTouchStart = (e: ReactTouchEvent) => {
    const t = e.touches[0]
    touchStart.current = { x: t.clientX, y: t.clientY }
  }
  const handleTouchEnd = (e: ReactTouchEvent) => {
    const start = touchStart.current
    touchStart.current = null
    if (!start || editMode) return
    const t = e.changedTouches[0]
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    // A page may scroll vertically now, so "mostly horizontal" is the test — not "not very vertical".
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    // Swiping off an interactive element is not a page flip (links/buttons/scrollable bodies keep their own semantics)
    const target = e.target as HTMLElement | null
    if (target?.closest?.('a,button,input,select,textarea,.bento-card__body')) return
    setPage((p) => Math.max(0, Math.min(pageCount - 1, dx < 0 ? p + 1 : p - 1)))
  }

  // Edit-mode dragging (RGL): track the edge page-flip target and a 600ms hover merge target.
  // Icons/folders are ordinary grid items, so folder merging happens by dropping one icon on another
  // icon/folder tile. Note: **no setState while dragging** — any re-render gives the controlled layout a
  // new array identity and RGL cancels the drag on the spot (measured: dragStart fires, transform never
  // moves, dragStop never arrives). Both highlights are command-written attributes.
  const pagerRef = useRef<HTMLDivElement>(null)
  const dragMeta = useRef<{ edge?: 'left' | 'right' }>({})
  /** Last pointer position during a drag: a drop's group is decided by where the user let go */
  const lastPointer = useRef<{ x: number; y: number } | null>(null)
  // After a drag the browser still fires a click on the same element from down/up — icons are <a>, and that click
  // would switch the workbench to another tool page (unmounting this Dashboard, which looks like the element
  // vanishing). Suppression window: clicks on the pager are swallowed for 350ms after dragStop.
  const suppressClickUntil = useRef(0)
  const hoverTargetId = useRef<string | null>(null)
  const mergeReadyId = useRef<string | null>(null)
  const mergeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Icon/folder rectangles at drag start: vertical compaction moves tiles during a drag, but the user aims at where they were. */
  const mergeRects = useRef<
    { id: string; left: number; right: number; top: number; bottom: number }[]
  >([])
  const setEdgeAttr = (edge: 'left' | 'right' | null) => {
    const pager = pagerRef.current
    if (!pager) return
    if (edge) pager.setAttribute('data-drag-edge', edge)
    else pager.removeAttribute('data-drag-edge')
  }
  const setMergeAttr = (id: string | null) => {
    const pager = pagerRef.current
    pager?.querySelectorAll('[data-merge-target]').forEach((el) => el.removeAttribute('data-merge-target'))
    if (!id || !pager) return
    const node = Array.from(pager.querySelectorAll('[data-wall-item]')).find(
      (el) => el.getAttribute('data-wall-item') === id,
    )
    node?.setAttribute('data-merge-target', '1')
  }
  const clearMergeHover = () => {
    if (mergeTimer.current) {
      clearTimeout(mergeTimer.current)
      mergeTimer.current = null
    }
    hoverTargetId.current = null
    mergeReadyId.current = null
    setMergeAttr(null)
  }
  /** Hovering an icon/folder for 600ms = merge; a quick pass only moves the dragged icon. */
  const watchMergeTarget = (candidate: string | null) => {
    if (candidate === hoverTargetId.current) return
    if (mergeTimer.current) {
      clearTimeout(mergeTimer.current)
      mergeTimer.current = null
    }
    mergeReadyId.current = null
    setMergeAttr(null)
    hoverTargetId.current = candidate
    if (!candidate) return
    mergeTimer.current = setTimeout(() => {
      mergeTimer.current = null
      if (hoverTargetId.current !== candidate) return
      mergeReadyId.current = candidate
      setMergeAttr(candidate)
    }, 600)
  }
  useEffect(() => () => {
    if (mergeTimer.current) clearTimeout(mergeTimer.current)
  }, [])

  /** Snapshot merge targets before RGL compaction shifts the tiles under the dragged item. */
  const handleDragStart = (
    _blockId: string,
    _layout: Layout,
    _oldItem: LayoutItem | null,
    newItem: LayoutItem | null,
  ) => {
    setDraggingId(newItem?.i ?? null)
    const draggedId = newItem?.i
    mergeRects.current = Array.from(pagerRef.current?.querySelectorAll('[data-wall-item]') ?? [])
      .filter((el) => {
        const kind = el.getAttribute('data-item-kind')
        return (kind === 'icon' || kind === 'folder') && el.getAttribute('data-wall-item') !== draggedId
      })
      .map((el) => {
        const r = el.getBoundingClientRect()
        return {
          id: el.getAttribute('data-wall-item') ?? '',
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        }
      })
      .filter((r) => r.id !== '')
  }

  const handleDrag = (
    _blockId: string,
    _layout: Layout,
    _oldItem: LayoutItem | null,
    newItem: LayoutItem | null,
    _placeholder: LayoutItem | null,
    e: Event,
  ) => {
    try {
      // No band offset to patch any more: each block is its own grid, so the placeholder RGL draws is
      // already in the right place — the offset arithmetic that used to live here is gone with the model.
      const ev = e as globalThis.MouseEvent
      if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        lastPointer.current = { x: ev.clientX, y: ev.clientY }
      }
      const rect = pagerRef.current?.getBoundingClientRect()
      const meta: { edge?: 'left' | 'right' } = {}
      let candidate: string | null = null
      if (rect && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        const x = ev.clientX - rect.left
        if (x < 56) meta.edge = 'left'
        else if (x > rect.width - 56) meta.edge = 'right'
        // Vertical edge auto-scroll: a page can be taller than the window (long-page mode, or a pinned
        // `pageRows`), and without this the rows below the fold are simply unreachable while dragging.
        // Who scrolls depends on the mode: a fixed pager with a pinned `pageRows` scrolls itself, while
        // a long page has no box of its own — the tool page's content area scrolls (nearest scrolling
        // ancestor), so ask the DOM instead of assuming `pagerRef`.
        const scroller = scrollBoxOf(pagerRef.current)
        const box = scroller?.getBoundingClientRect()
        if (scroller && box) {
          const scrollable = scroller.scrollHeight - scroller.clientHeight
          const y = ev.clientY - box.top
          const EDGE = 64
          if (y < EDGE) {
            scroller.scrollTop = Math.max(0, scroller.scrollTop - Math.round((EDGE - y) / 2))
          } else if (y > box.height - EDGE) {
            scroller.scrollTop = Math.min(
              scrollable,
              scroller.scrollTop + Math.round((y - (box.height - EDGE)) / 2),
            )
          }
        }
        const draggedId = newItem?.i
        const dragged = draggedId ? items.find((it) => it.id === draggedId) : undefined
        // The dragged tile sits on top of the pointer, so elementsFromPoint cannot see the tile
        // underneath. Drag-start rectangles also survive RGL's vertical compaction.
        if (dragged?.kind === 'icon') {
          const target = mergeRects.current.find(
            (r) =>
              ev.clientX >= r.left &&
              ev.clientX <= r.right &&
              ev.clientY >= r.top &&
              ev.clientY <= r.bottom,
          )
          candidate = target?.id ?? null
        }
      }
      dragMeta.current = meta
      setEdgeAttr(meta.edge ?? null)
      watchMergeTarget(candidate)
    } catch {
      // Drag telemetry failing must not break the whole drag chain.
      dragMeta.current = {}
      clearMergeHover()
    }
  }

  const handleDragStop = (
    _blockId: string,
    layout: Layout,
    _oldItem: LayoutItem | null,
    newItem: LayoutItem | null,
  ) => {
    suppressClickUntil.current = Date.now() + 350
    setDraggingId(null)
    const draggedId = newItem?.i ?? null
    const mergeId = mergeReadyId.current
    const meta = dragMeta.current
    dragMeta.current = {}
    mergeRects.current = []
    clearMergeHover()
    setEdgeAttr(null)
    if (!draggedId || !customize) return

    // 1) Freeze every position on this page first (original-position entries for members that were dragged
    // are kept, so removing/dissolving can put them back)
    const snapshot: Record<string, WallLayoutEntry> = { ...customize.prefs.layout }
    for (const li of layout) {
      // Same as handleResizeStop: on narrow screens write only the dragged item (reflow coordinates are not user intent)
      if (cols !== BASE_COLS && li.i !== draggedId) continue
      const kind = items.find((it) => it.id === li.i)?.kind ?? 'cell'
      snapshot[li.i] = toBaseEntry({ page, x: li.x, y: li.y, w: li.w, h: li.h }, cols, kind)
    }
    let foldersNext = folders
    const dragged = items.find((it) => it.id === draggedId)

    if (dragged?.kind === 'icon' && mergeId && mergeId !== draggedId) {
      if (mergeId.startsWith('folder:')) {
        // Drop onto an existing folder = join it.
        const folder = folders.find((f) => folderTileId(f.id) === mergeId)
        if (folder && !folder.memberIds.includes(draggedId)) {
          foldersNext = folders.map((f) =>
            f.id === folder.id ? { ...f, memberIds: [...f.memberIds, draggedId] } : f,
          )
        }
      } else {
        // Drop onto another icon = create a folder at the target's 1×1 slot.
        const target = iconById.get(mergeId)
        const targetEntry = snapshot[mergeId] ?? mergedLayout[mergeId]
        if (target && targetEntry) {
          const fid = `f${Date.now().toString(36)}`
          snapshot[folderTileId(fid)] = fixedIconEntry({ ...targetEntry })
          foldersNext = [
            ...folders,
            { id: fid, name: target.name, memberIds: [mergeId, draggedId] },
          ]
        }
      }
    }

    if (foldersNext === folders && meta.edge) {
      // Dragging to the viewport edge = cross-page (hover-to-flip preview is deferred; edge-drop flipping ships first)
      const targetPage = Math.max(
        0,
        Math.min(pageCount - 1, meta.edge === 'left' ? page - 1 : page + 1),
      )
      if (targetPage !== page && snapshot[draggedId]) {
        snapshot[draggedId] = { ...snapshot[draggedId], page: targetPage }
        setPage(targetPage)
      }
    }

    // Single write: layout is written exactly once (updateFolders' layout deletion is overlay-only; writing again
    // in the same frame would overwrite this with the stale snapshot — measured)
    customize.onLayout(snapshot)
    if (foldersNext !== folders) customize.onFolders(foldersNext)
    // Dropping inside a group joins it, dropping outside leaves it. The pointer position is the answer
    // (the block rectangles come from the DOM), not the stored coordinates.
    if (lastPointer.current) {
      const nextGroups = groupsAfterDrop(draggedId, lastPointer.current, page)
      if (nextGroups) customize.onGroups(nextGroups)
    }
  }

  /** Page editing (edit mode only): a page is the user's — add an empty one, rename, delete, reorder */
  const addPage = () => {
    if (!customize) return
    const next = [...(customize.prefs.pages ?? [])]
    // Keep the list long enough to cover pages that exist only because content spilled onto them
    while (next.length < pageCount) next.push('')
    next.push(t('dashboard.pages.newName', { page: next.length + 1 }))
    customize.onPages(next)
    setPage(next.length - 1)
  }
  const renamePage = (index: number) => {
    if (!customize) return
    const current = (customize.prefs.pages ?? [])[index] ?? ''
    setRenamingPage({ index, value: current })
  }
  const commitRenamePage = () => {
    if (!customize || !renamingPage) return
    const next = [...(customize.prefs.pages ?? [])]
    while (next.length < pageCount) next.push('')
    next[renamingPage.index] = renamingPage.value.trim().slice(0, 24)
    customize.onPages(next)
    setRenamingPage(null)
  }
  const removePage = async (index: number) => {
    if (!customize || pageCount <= 1) return
    const onPage = Object.values(customize.prefs.layout ?? {}).filter((e) => e.page === index).length
    const question = onPage
      ? t('dashboard.pages.deleteAskWithCards', { count: onPage })
      : t('dashboard.pages.deleteAsk')
    if (
      !(await uiConfirm({
        title: t('dashboard.pages.delete'),
        message: question,
        confirmLabel: t('common.delete'),
        danger: true,
      }))
    ) {
      return
    }
    const next = [...(customize.prefs.pages ?? [])]
    while (next.length < pageCount) next.push('')
    next.splice(index, 1)
    customize.onPages(next)
    customize.onDeletePage(index)
    setPage((p) => Math.max(0, Math.min(p, pageCount - 2)))
  }

  /**
   * Page dots: numeric dots plus a red dot on pages holding an alert cell. In edit mode a page becomes
   * editable — drag to reorder, double-click to rename, `×` to delete (its cards go back to the
   * library), `+` to add an empty page (a page the user added stays even when earlier ones are not
   * full, exactly like a phone home screen).
   */
  const pageDots = pageCount > 1 || editMode ? (
    <nav
      className="page-dots"
      data-page-dots
      data-edit={editMode ? '1' : undefined}
      data-page-nav-align={navAlign}
      data-page-label={pageLabel}
      aria-label={t('dashboard.pages.aria')}
    >
      {Array.from({ length: pageCount }, (_, i) => {
        const displayName = pageName(i) || t('dashboard.pages.newName', { page: i + 1 })
        const tabText = pageLabel === 'name' ? displayName : String(i + 1)
        const isRenaming = editMode && renamingPage?.index === i
        return (
        <div
          key={i}
          className="page-dots__slot"
          data-active={i === page ? '1' : undefined}
          data-renaming={isRenaming ? '1' : undefined}
          draggable={editMode && !isRenaming}
          onDragStart={() => !isRenaming && setDragPage(i)}
          onDragOver={(e) => editMode && !isRenaming && e.preventDefault()}
          onDrop={() => {
            if (editMode && !isRenaming && dragPage !== null) customize?.onMovePage(dragPage, i)
            setDragPage(null)
          }}
        >
          {isRenaming ? (
            <input
              type="text"
              className="page-dots__input"
              data-page-rename-input={i}
              aria-label={t('dashboard.pages.rename')}
              placeholder={t('dashboard.pages.newName', { page: i + 1 })}
              value={renamingPage.value}
              maxLength={24}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setRenamingPage({ index: i, value: e.target.value })}
              onBlur={commitRenamePage}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitRenamePage()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setRenamingPage(null)
                }
              }}
            />
          ) : (
            <>
              <button
                data-page-dot={i}
                aria-current={i === page ? 'page' : undefined}
                title={editMode ? t('dashboard.pages.renameHint', { name: displayName }) : (pageName(i) || undefined)}
                aria-label={
                  pagesWithAlert.has(i)
                    ? t('dashboard.pages.labelAlert', { page: i + 1 })
                    : pageName(i)
                      ? t('dashboard.pages.labelNamed', { page: i + 1, name: pageName(i) })
                      : t('dashboard.pages.label', { page: i + 1 })
                }
                onClick={() => setPage(i)}
                onDoubleClick={() => editMode && renamePage(i)}
              >
                <span className={pageLabel === 'name' ? 'page-dots__name' : 'page-dots__num'}>
                  {tabText}
                </span>
                {pagesWithAlert.has(i) && <span className="page-dots__alert" data-page-alert={i} />}
              </button>
              {editMode && i === page && (
                <button
                  className="page-dots__rename"
                  data-page-rename={i}
                  title={t('dashboard.pages.rename')}
                  aria-label={t('dashboard.pages.rename')}
                  onClick={() => renamePage(i)}
                >
                  <Icon name="edit" size={11} />
                </button>
              )}
              {editMode && pageCount > 1 && (
                <button
                  className="page-dots__remove"
                  data-page-remove={i}
                  title={t('dashboard.pages.delete')}
                  aria-label={t('dashboard.pages.delete')}
                  onClick={() => removePage(i)}
                >
                  <Icon name="close" size={11} />
                </button>
              )}
            </>
          )}
        </div>
        )
      })}
      {editMode && (
        <button
          className="page-dots__add"
          data-page-add
          title={t('dashboard.pages.add')}
          aria-label={t('dashboard.pages.add')}
          onClick={addPage}
        >
          +
        </button>
      )}
      {editMode && (
        <button
          className="page-dots__add page-dots__add--region"
          data-page-region-add
          title={t('dashboard.region.add')}
          aria-label={t('dashboard.region.add')}
          onClick={addRegion}
        >
          {t('dashboard.region.addShort')}
        </button>
      )}
    </nav>
  ) : null

  const editFooter = customize ? (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-text-3)]">
        <span className="truncate">
          {data
            ? t('dashboard.count', { count: shownCount }) +
              (abnormal > 0
                ? t('dashboard.countAbnormal', { count: abnormal })
                : shownCount > 0
                  ? t('dashboard.countAllOk')
                  : '')
            : ''}
        </span>
        {data && (
          <span className="shrink-0" title={t('dashboard.generatedAt', { time: data.generated_at })}>
            {CLOCK_FMT.format(now)}
          </span>
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={refreshing || loading}
          className="ui-btn ui-btn--ghost ui-btn--icon shrink-0"
          title={t('dashboard.refresh')}
          aria-label={t('dashboard.refresh')}
        >
          <Icon name="refresh" />
        </button>
        <button
          type="button"
          data-edit-trigger
          onClick={() => {
            customize.setEditMode(false)
            customize.setOpen(false)
          }}
          aria-pressed={editMode}
          className="ui-btn ui-btn--primary shrink-0"
          title={t('dashboard.done')}
        >
          <Icon name="check" size={14} />
          <span>{t('dashboard.done')}</span>
        </button>
      </div>
    </div>
  ) : null

  return (
    <div className="space-y-4">
      {/* The wall's name for assistive tech lives here (visual chrome lives in the sidebar). */}
      <h2 className="sr-only">{t('dashboard.title')}</h2>
      {/* The wall is configured in **files** (`~/.ihub/wall.yaml` + `wall.layout.json`), so two things
          that only exist because of that surface here instead of silently: a hand edit that did not
          survive validation, and a file change that arrived while edit mode was on (applying it
          mid-edit would reflow the grid under the finger — so it waits for an explicit reload). */}
      {customize && (customize.wallConflict || customize.wallWarnings.length > 0) && (
        <div className="wall-notice" data-wall-notice>
          {customize.wallConflict && (
            <div className="wall-notice__row" data-wall-conflict>
              <Icon name="refresh" />
              <span>{t('dashboard.wall.externalChange')}</span>
              <button
                data-wall-reload
                onClick={customize.onReloadWall}
                className="px-2 py-1 rounded-md text-xs bg-white/10 hover:bg-white/15 text-neutral-200"
              >
                {t('dashboard.wall.reload')}
              </button>
            </div>
          )}
          {customize.wallWarnings.map((warning) => (
            <div key={warning} className="wall-notice__row wall-notice__row--warn" data-wall-warning>
              {warning}
            </div>
          ))}
        </div>
      )}

      {/* An open failure shows one line and does not interrupt the rest of the wall (same principle as the error state) */}
      {webError && (
        <CardState
          kind="warn"
          actions={
            <button
              onClick={() => setWebError('')}
              className="px-3 py-1.5 rounded-lg text-xs bg-white/10 hover:bg-white/15 text-neutral-200"
            >
              {t('dashboard.gotIt')}
            </button>
          }
        >
          {t('dashboard.webError', { message: webError })}
        </CardState>
      )}

      {/* One loading announcement for both first-paint shapes (the wall's own stand-ins, or the five
          placeholder cards): the visual is a skeleton, assistive tech gets the sentence */}
      {previewOnly && (
        <span className="sr-only" role="status">
          {t('dashboard.loading')}
        </span>
      )}

      {/* First paint of a wall with nothing to preview (first run / cleared wall): five placeholder
          cards are then the whole wall. A wall the files already describe is not drawn here — its own
          blocks paint their cards as stand-ins, so no block is pushed below a separate skeleton. */}
      {previewOnly && !error && noWallToPreview && (
        <div
          className="bento-grid"
          data-testid="wall-skeleton"
          data-skeleton-cards={PLACEHOLDER_SPANS.length}
        >
          {PLACEHOLDER_SPANS.map((span, i) => (
            <Card key={`skeleton-${i}`} id={`wall-skeleton-${i}`} span={span} loading />
          ))}
        </div>
      )}

      {/* Error state: dim only this block, the page never blanks; last data (if any) keeps rendering below */}
      {error && (
        <CardState
          kind="error"
          hint={error.hint || t('dashboard.errorHint')}
          actions={
            <button
              onClick={() => void load()}
              className="px-3 py-1.5 rounded-lg text-xs bg-white/10 hover:bg-white/15 text-neutral-200"
            >
              {t('common.retry')}
            </button>
          }
        >
          {error.message}
        </CardState>
      )}

      {/* Empty state: 200 + total: 0 is neither an error nor loading; having cells that are all hidden locally is a different case */}
      {data && enabled.length === 0 && visibleIconIds.length === 0 && folders.length === 0 && !error && (
        <CardState kind="empty">
          {t('dashboard.empty.noCellsPrefix')}
          <code className="font-mono">~/.ihub/dashboard.json</code>
          {t('dashboard.empty.noCellsSuffix')}
        </CardState>
      )}
      {data && enabled.length > 0 && cells.length === 0 && visibleIconIds.length === 0 && folders.length === 0 && !error && (
        <CardState kind="empty">{t('dashboard.empty.allHidden')}</CardState>
      )}

      {/* ——— Phase C: single grid engine + paging (D7) ———
          Zone headers are gone (zone/order is only placement metadata); only the current page renders; page dots
          carry alert markers; handle dragging is enabled only in edit mode (the customize popover open). The
          container ref doubles as RGL's width measurement. In edit mode the component library drawer hangs on the
          right (narrow screens turn it into a full panel floating over the wall, see CSS). */}
      {(() => {
        const editDrawer =
          editMode && libraryOpen && customize ? (
            <ComponentLibrary
              inSidebar={Boolean(sidebarEditHost)}
              items={libraryItems}
              onAdd={addFromLibrary}
              onLocate={locateLibraryItem}
              footer={editFooter}
              customizePanel={
                <PanelCustomize
                  embedded
                  prefs={customize.prefs}
                  onTheme={customize.onTheme}
                  onSkin={customize.onSkin}
                  onPacking={customize.onPacking}
                  onPageMode={customize.onPageMode}
                  onPageNav={customize.onPageNav}
                  onPageNavAlign={customize.onPageNavAlign}
                  onPageLabel={customize.onPageLabel}
                  onPageRows={customize.onPageRows}
                  onReset={customize.onReset}
                  configPath={customize.wallPaths?.yaml}
                />
              }
            />
          ) : null
        return (
          <>
            {editDrawer && sidebarEditHost ? createPortal(editDrawer, sidebarEditHost) : null}
            <div className="bento-stage" data-library-open={editDrawer && !sidebarEditHost ? '1' : undefined}>
            {editDrawer && !sidebarEditHost ? editDrawer : null}
      <div
        className="wall-pages"
        data-page-nav={navPos}
        // The switcher is the pager's sibling when it sits on top, so the mode has to be readable
        // from the wrapper too: long-page stickiness is scoped by it (see bento.css).
        data-page-mode={freeMode ? 'free' : 'fixed'}
      >
        {navPos === 'top' && pageDots}
      <div
        ref={pagerRef}
        className="wall-pager"
        style={pagerStyle}
        data-wall-pager
        data-page={page}
        data-pages={pageCount}
        data-cols={cols}
        data-edit-mode={editMode ? '1' : '0'}
        data-row-height={rowHeight}
        data-grid-gap={GRID_GAP}
        data-packing={customize?.prefs.packing ?? 'compact'}
        data-page-mode={freeMode ? 'free' : 'fixed'}
        data-page-nav={navPos}
        onDragOver={(e) => {
          // Accept only drops from the component library (HTML5 drag defaults to "reject", so preventDefault is required)
          if (!editMode || !libraryOpen) return
          if (!e.dataTransfer.types.includes('application/x-ihub-component')) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          e.currentTarget.setAttribute('data-drop-active', '1')
        }}
        onDragLeave={() => pagerRef.current?.removeAttribute('data-drop-active')}
        onDrop={(e) => {
          pagerRef.current?.removeAttribute('data-drop-active')
          if (!editMode || !libraryOpen) return
          const id =
            e.dataTransfer.getData('application/x-ihub-component') ||
            e.dataTransfer.getData('text/plain')
          if (!id || !libraryItems.some((it) => it.id === id)) return
          e.preventDefault()
          dropFromLibrary(id, e.clientX, e.clientY)
        }}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onDragStart={(e) => e.preventDefault()}
        onClickCapture={(e) => {
          if (Date.now() < suppressClickUntil.current) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
      >
        <div ref={containerRef} className="bento-grid wall-grid" data-wall-grid>
          {/* —— Groups: each one is a real container on the page grid ——
               The page is a 12-column CSS grid of blocks; a block spans `span` columns, holds its own
               header, and lays its cards out in its own grid. Nothing about a group's position or size
               is computed here — document order and `align-items: start` do it, which is also what makes
               folding free the right number of rows without any arithmetic (see `verify-groups-browser`). */}
          {widthReady && width > 0 && (
            <div
              className="wall-blocks"
              data-wall-blocks
              data-cols={cols}
              style={{ '--wall-cols': cols } as CSSProperties}
            >
              {plan.lines.map((line, lineIndex) => (
                <div className="wall-block-line" key={lineIndex} data-block-line={lineIndex}>
                  {line.map((g) => {
                    const rows = rowsOf(g.id)
                    const members = membersOf(g.id)
                    return (
                      <GroupBlock
                        key={g.id}
                        group={g}
                        rows={rows}
                        cols={g.span}
                        editMode={editMode}
                        renaming={renamingRegion === g.id}
                        pageOptions={pageOptions}
                        dragging={dragRegion === g.id}
                        dropTarget={dragOverRegion === g.id}
                        onToggle={toggleRegion}
                        onStartRename={setRenamingRegion}
                        onCommitRename={renameRegion}
                        onRemove={removeRegion}
                        onResizeStart={(e) => startGroupResize(e, g)}
                        onDragStart={startRegionDrag}
                        onDragEnd={endRegionDrag}
                        onDragOver={overRegion}
                        onDragLeave={leaveRegion}
                        onDrop={dropOnRegion}
                        onMoveStep={moveRegionStep}
                        onMoveToPage={moveRegionToPage}
                      >
                        {!g.collapsed && (
                          <GroupGrid
                            id={g.id}
                            members={members}
                            items={pageItems}
                            cols={g.span}
                            rowHeight={rowHeight}
                            gap={GRID_GAP}
                            editMode={editMode}
                            renderItem={renderWallItem}
                            onDragStart={handleDragStart}
                            onDrag={handleDrag}
                            onDragStop={handleDragStop}
                            onResizeStop={handleResizeStop}
                          />
                        )}
                      </GroupBlock>
                    )
                  })}
                </div>
              ))}
              {/* Cards that belong to no group: the page's implicit trailing block, full width, no header */}
              {membersOf(LOOSE_GROUP).length > 0 && (
                <div className="wall-block-line" data-block-line="loose">
                  <section
                    className="wall-block wall-block--loose"
                    data-wall-block-loose
                    // 散卡块铺满整行：它是页面网格里的一格，不给 span 就会被塞进第 1 列
                    // （实测：整面墙塌成 84px 宽，卡片被压成一条竖线）
                    style={{ gridColumn: `span ${cols}` }}
                  >
                    <GroupGrid
                      id={LOOSE_GROUP}
                      members={membersOf(LOOSE_GROUP)}
                      items={pageItems}
                      cols={cols}
                      rowHeight={rowHeight}
                      gap={GRID_GAP}
                      editMode={editMode}
                      renderItem={renderWallItem}
                      onDragStart={handleDragStart}
                      onDrag={handleDrag}
                      onDragStop={handleDragStop}
                      onResizeStop={handleResizeStop}
                    />
                  </section>
                </div>
              )}
            </div>
          )}
        </div>

        {navPos === 'bottom' && pageDots}
      </div>

        {/* Highlight when dragged to the viewport edge: releasing flips to the adjacent page (the attribute is written
            imperatively by handleDrag to avoid re-rendering mid-drag) */}

        {/* Size preset menu (P2): fixed positioning plus a transparent scrim that closes it on an outside click.
            Not mounted inside a grid item: RGL's transform creates a stacking context and neighbours would cover the menu. */}
        {sizeMenu &&
          (() => {
            const target = items.find((i) => i.id === sizeMenu.id)
            // Stale menu state or a fixed 1×1 folder must never open a size menu.
            if (!target || target.kind === 'folder') return null
            const cur = target.entry
            const min = minBox(target.kind)
            return (
              <>
                <div className="bento-size-scrim" onClick={() => setSizeMenu(null)} />
                <div
                  className="bento-size-menu"
                  data-size-popup={sizeMenu.id}
                  role="menu"
                  aria-label={t('dashboard.size.menuAria', { id: sizeMenu.id })}
                  style={{ left: sizeMenu.x, top: sizeMenu.y }}
                >
                  {cur && (
                    <>
                      <div className="bento-size-stepper">
                        <span>{t('dashboard.size.width')}</span>
                        <div className="bento-size-stepper__ctrl">
                          <button
                            type="button"
                            data-size-w-dec
                            disabled={cur.w <= min.minW}
                            onClick={() => applyBox(sizeMenu.id, cur.w - 1, cur.h)}
                          >
                            −
                          </button>
                          <span className="bento-size-stepper__val">{cur.w}</span>
                          <button
                            type="button"
                            data-size-w-inc
                            disabled={cur.w >= BASE_COLS}
                            onClick={() => applyBox(sizeMenu.id, cur.w + 1, cur.h)}
                          >
                            +
                          </button>
                        </div>
                      </div>
                      <div className="bento-size-stepper">
                        <span>{t('dashboard.size.height')}</span>
                        <div className="bento-size-stepper__ctrl">
                          <button
                            type="button"
                            data-size-h-dec
                            disabled={cur.h <= min.minH}
                            onClick={() => applyBox(sizeMenu.id, cur.w, cur.h - 1)}
                          >
                            −
                          </button>
                          <span className="bento-size-stepper__val">{cur.h}</span>
                          <button
                            type="button"
                            data-size-h-inc
                            disabled={cur.h >= 8}
                            onClick={() => applyBox(sizeMenu.id, cur.w, cur.h + 1)}
                          >
                            +
                          </button>
                        </div>
                      </div>
                      <div className="bento-size-quick">
                        {[
                          { label: '1×1', w: 1, h: 1 },
                          { label: '2×1', w: 2, h: 1 },
                          { label: '3×2', w: 3, h: 2 },
                          { label: '6×2', w: 6, h: 2, preset: 'md' },
                          { label: '12×2', w: 12, h: 2, preset: 'full' },
                        ].map((q) => {
                          const on = cur.w === q.w && cur.h === q.h
                          return (
                            <button
                              key={q.label}
                              type="button"
                              role="menuitem"
                              data-size-preset={q.preset}
                              aria-pressed={on}
                              className={on ? 'is-on' : ''}
                              onClick={() => {
                                applyBox(sizeMenu.id, q.w, q.h)
                                setSizeMenu(null)
                              }}
                            >
                              {q.label}
                            </button>
                          )
                        })}
                      </div>
                    </>
                  )}
                  {/* Clearing the size preference = back to "height follows content" (P3). Bookmark
                      tiles have an explicit geometry only, so the auto-height item is cell-only. */}
                  {target.kind === 'cell' && (
                    <button
                      type="button"
                      role="menuitem"
                      data-size-auto="1"
                      aria-pressed={!customize?.prefs.sizes[sizeMenu.id]}
                      className={!customize?.prefs.sizes[sizeMenu.id] ? 'is-on' : ''}
                      onClick={() => {
                        useAutoHeight(sizeMenu.id)
                        setSizeMenu(null)
                      }}
                    >
                      {t('dashboard.size.auto')}
                    </button>
                  )}
                  <span className="bento-size-menu__hint">{t('dashboard.size.hint')}</span>
                </div>
              </>
            )
          })()}

        {/* Folder overlay: open/remove members, rename, dissolve */}
        {openFolder && (
          <FolderOverlay
            folder={openFolder}
            members={folderMembersOf(openFolder)}
            onOpenMember={(member) => {
              openIconItem(member, onOpenTool)
              setOpenFolderId(null)
            }}
            onRemoveMember={(memberId) => {
              updateFolders(
                folders
                  .map((f) =>
                    f.id === openFolder.id
                      ? { ...f, memberIds: f.memberIds.filter((m) => m !== memberId) }
                      : f,
                  )
                  .filter((f) => f.memberIds.length > 0),
              )
            }}
            onRename={() => {
              void uiPrompt({
                title: t('dashboard.folder.rename'),
                message: t('dashboard.folder.renamePrompt'),
                defaultValue: openFolder.name,
                maxLength: 24,
              }).then((name) => {
                if (name && name.trim()) {
                  updateFolders(
                    folders.map((f) =>
                      f.id === openFolder.id ? { ...f, name: name.trim() } : f,
                    ),
                  )
                }
              })
            }}
            onDissolve={() => {
              updateFolders(folders.filter((f) => f.id !== openFolder.id))
              setOpenFolderId(null)
            }}
            onClose={() => setOpenFolderId(null)}
          />
        )}
      </div>
      </div>
      </>
        )
      })()}
    </div>
  )
}
