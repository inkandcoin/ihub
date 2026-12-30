/**
 * Panel preferences: theme, per-card size overrides, card visibility, desktop layout, icon folders.
 *
 * **The truth lives in two files** (`~/.ihub/wall.yaml` + `~/.ihub/wall.layout.json`, see
 * `ihub/server/adapters/_wall_config.py`), so the wall survives a cleared browser cache, another
 * machine's copy of the folder, and a `git checkout` of a hand-edited config. This module is:
 *
 *   * the **decoder** — `sanitizePrefs` keeps only known fields with valid values, so a half-broken
 *     payload from either side can never stop the panel from booting;
 *   * the **local cache** — the same JSON is mirrored into localStorage, so the first paint already
 *     has the right theme and no request has to finish before the grid is drawn;
 *   * the **wire shape** — `toWallSnapshot` turns the state into the `config` object
 *     `POST /api/dashboard/wall` takes (`order` / `pages` are read-only declarations, never sent).
 *
 * Defaults = factory state (theme=dark, skin=ihub, sizes empty = declared size, hidden empty = all visible,
 * layout empty = default shelf packing, folders empty = no folders).
 */
import type { CardSpan } from './components/Card'
import type { WallConfig } from './api'

export type PageMode = 'fixed' | 'free'
export type PageNav = 'top' | 'bottom'
export type PageNavAlign = 'center' | 'left'
export type PageLabelMode = 'number' | 'name'

/** Dark is the factory default (see the palette comment in bento.css) */
export type ThemeMode = 'dark' | 'light'

/**
 * Colour skin — orthogonal to `ThemeMode`: the mode picks the brightness direction, the skin picks
 * whose palette is on top (`html[data-skin]`, see theme-skins.css). `ihub` is the factory green and
 * needs no override, so it is also the "nothing chosen" value.
 */
export type ThemeSkin = 'ihub' | 'moss' | 'cyber' | 'sublucis' | 'vermilion'

/** Every skin the UI offers, in display order (the palette lives in theme-skins.css, not here) */
export const SKINS: readonly ThemeSkin[] = ['ihub', 'moss', 'cyber', 'sublucis', 'vermilion']

/**
 * Grid packing mode (P2):
 *  - `compact`: RGL compacts vertically, items always float up, no empty rows;
 *  - `free`: no compaction — items stay where they were dropped, and gaps are gaps the **user**
 *    asked for.
 */
export type PackingMode = 'compact' | 'free'

/**
 */
/** Size presets (12-column base): sm=1×1 (icon), md=6×2, lg=6×4, full=12×2 (full width) */
export type CardSize = CardSpan

/**
 * One entry per item (phase C / D7): `page` is the page index, `x/y/w/h` are grid coordinates
 * inside that page (12-column base, clamped to 6/3 when rendering narrow screens). Only items the
 * user has dragged get an entry; ids without one use the default shelf packing.
 *
 * Note: `w/h` are **free values**, not limited to the four tiers — P2 added resizing, so whatever
 * the user dragged to wins.
 */
export interface WallLayoutEntry {
  page: number
  x: number
  y: number
  w: number
  h: number
}

/** Icon folder (phase C / D7): icons only; members keep their layout entries so dissolving restores them in place */
export interface WallFolder {
  id: string
  name: string
  memberIds: string[]
}

/**
 * A **group**: a titled container of cards on one page.
 *
 * It is a real container: cards are laid out in the group's own grid, so a card's coordinates are local
 * to it and "the group is too small for its cards" cannot happen. It has no position of its own beyond
 * `span` — document order decides where it sits and two groups share a line when their spans add up to
 * 12. `collapsed` hides the cards and leaves the header bar; it is view state and lives in the layout
 * file. See `wallGroups.ts` for the model and why it replaced the old frame rectangle.
 */
export interface WallRegion {
  id: string
  name: string
  page: number
  /** Columns of the page grid this group spans (1..12). Its height is its contents. */
  span: number
  /** Folded: only the header bar is drawn, the cards are not rendered */
  collapsed?: boolean
}

export interface PanelPrefs {
  theme: ThemeMode
  /** Palette on top of the mode (wall.yaml `appearance.skin`); `ihub` = the factory green */
  skin: ThemeSkin
  /** Page behaviour and switcher placement (wall.yaml `appearance.page*`) */
  pageMode: PageMode
  pageNav: PageNav
  pageNavAlign: PageNavAlign
  pageLabel: PageLabelMode
  /** Rows per page in fixed mode; 0 = derive from the window */
  pageRows: number
  /** card id → size override; unregistered ids keep their declared default size */
  sizes: Record<string, CardSize>
  /** hidden card ids: skipped by both grid and sidebar; the customize popover can re-enable them */
  hidden: string[]
  /** desktop layout: id → page + in-page coordinates; persisted after drag/resize, cleared by "reset" */
  layout: Record<string, WallLayoutEntry>
  /** grid packing mode: compact (vertical compaction) / free (stays where dropped) */
  packing: PackingMode
  /** icon folders (phase C): same lifecycle as layout, cleared by "reset" as well */
  folders: WallFolder[]
  /** titled frames that group cards on a page (see `WallRegion`); their names live in wall.yaml */
  regions: WallRegion[]
  /**
   * **Declared** membership: card id → region id. Not derived from coordinates — dragging a card into
   * a frame writes it here (→ `cells[].group` in wall.yaml), dragging it out removes it, and a hand
   * edit can join a card to a frame without also pinning where it sits.
   */
  groups: Record<string, string>
  /**
   * Page names (`pages:` in wall.yaml). Read-only for the UI: their count is the minimum page count,
   * so a hand edit can reserve an empty page for later.
   */
  pages: string[]
  /**
   * ids in `cells:` order (wall.yaml): listed items pack first, in that order; everything else follows
   * in registry order. Read-only for the UI — the file owns membership and order.
   */
  order: string[]
}

export const PANEL_PREFS_KEY = 'ihub.panel.prefs'
/** Set while a change has not been confirmed by the backend, so a lost write is retried on next boot */
export const PANEL_PENDING_KEY = 'ihub.panel.pending'
/**
 * One-shot flag: "this browser has already decided between its cache and the config file". First run
 * after an upgrade pushes the cache into the file once (see App.tsx), so a wall that lived only in
 * localStorage is not silently replaced by the factory template.
 */
export const PANEL_MIGRATED_KEY = 'ihub.panel.migrated'
/**
 * Announced by the settings page's theme switch: the wall's prefs state (and therefore the write to
 * wall.yaml) is owned by App.tsx, so that page asks instead of writing a second code path.
 */
export const PANEL_THEME_EVENT = 'ihub:theme'
/** Same contract as PANEL_THEME_EVENT, for the palette (`ThemeSkin`). */
export const PANEL_SKIN_EVENT = 'ihub:skin'

export const DEFAULT_PREFS: PanelPrefs = {
  theme: 'dark',
  skin: 'ihub',
  pageMode: 'free',
  pageNav: 'bottom',
  pageNavAlign: 'center',
  pageLabel: 'number',
  pageRows: 0,
  sizes: {},
  hidden: [],
  layout: {},
  packing: 'compact',
  folders: [],
  regions: [],
  groups: {},
  pages: [],
  order: [],
}

const THEMES: readonly string[] = ['dark', 'light']
const PACKINGS: readonly string[] = ['compact', 'free']
const SIZES: readonly string[] = ['sm', 'md', 'lg', 'full']

/** Keep only known values: unknown fields and invalid values are dropped (empty result = all defaults) */
export function sanitizePrefs(raw: unknown): PanelPrefs {
  const prefs: PanelPrefs = {
    theme: 'dark',
    skin: 'ihub',
    pageMode: 'free',
    pageNav: 'bottom',
    pageNavAlign: 'center',
    pageLabel: 'number',
    pageRows: 0,
    sizes: {},
    hidden: [],
    layout: {},
    packing: 'compact',
    folders: [],
    regions: [],
    groups: {},
    pages: [],
    order: [],
  }
  if (typeof raw !== 'object' || raw === null) return prefs
  const obj = raw as Record<string, unknown>

  if (typeof obj.packing === 'string' && PACKINGS.includes(obj.packing)) {
    prefs.packing = obj.packing as PackingMode
  }

  if (typeof obj.theme === 'string' && THEMES.includes(obj.theme)) {
    prefs.theme = obj.theme as ThemeMode
  }
  if (typeof obj.skin === 'string' && SKINS.includes(obj.skin as ThemeSkin)) {
    prefs.skin = obj.skin as ThemeSkin
  }
  if (obj.pageMode === 'fixed' || obj.pageMode === 'free') prefs.pageMode = obj.pageMode
  if (obj.pageNav === 'top' || obj.pageNav === 'bottom') prefs.pageNav = obj.pageNav
  if (obj.pageNavAlign === 'center' || obj.pageNavAlign === 'left') prefs.pageNavAlign = obj.pageNavAlign
  if (obj.pageLabel === 'number' || obj.pageLabel === 'name') prefs.pageLabel = obj.pageLabel
  if (typeof obj.pageRows === 'number' && Number.isFinite(obj.pageRows)) {
    const rows = Math.floor(obj.pageRows)
    prefs.pageRows = rows === 0 || (rows >= 4 && rows <= 12) ? rows : 0
  }
  if (typeof obj.sizes === 'object' && obj.sizes !== null) {
    for (const [id, size] of Object.entries(obj.sizes as Record<string, unknown>)) {
      if (typeof id === 'string' && typeof size === 'string' && SIZES.includes(size)) {
        prefs.sizes[id] = size as CardSize
      }
    }
  }
  if (Array.isArray(obj.hidden)) {
    prefs.hidden = obj.hidden.filter((id): id is string => typeof id === 'string')
  }
  if (typeof obj.layout === 'object' && obj.layout !== null) {
    for (const [id, entry] of Object.entries(obj.layout as Record<string, unknown>)) {
      if (typeof id !== 'string' || typeof entry !== 'object' || entry === null) continue
      const e = entry as Record<string, unknown>
      const nums = [e.page, e.x, e.y, e.w, e.h].map((v) => (typeof v === 'number' ? v : NaN))
      if (nums.some((v) => !Number.isFinite(v) || v < 0)) continue
      prefs.layout[id] = {
        page: Math.floor(nums[0]),
        x: Math.floor(nums[1]),
        y: Math.floor(nums[2]),
        w: Math.max(1, Math.floor(nums[3])),
        h: Math.max(1, Math.floor(nums[4])),
      }
    }
  }
  if (Array.isArray(obj.folders)) {
    for (const f of obj.folders) {
      if (typeof f !== 'object' || f === null) continue
      const folder = f as Record<string, unknown>
      if (typeof folder.id !== 'string' || typeof folder.name !== 'string') continue
      if (!Array.isArray(folder.memberIds)) continue
      const memberIds = folder.memberIds.filter((m): m is string => typeof m === 'string')
      if (memberIds.length === 0) continue // an empty folder is meaningless — drop it
      prefs.folders.push({ id: folder.id, name: folder.name, memberIds })
    }
  }
  if (Array.isArray(obj.regions)) {
    for (const r of obj.regions) {
      if (typeof r !== 'object' || r === null) continue
      const region = r as Record<string, unknown>
      if (typeof region.id !== 'string' || !region.id) continue
      const page = typeof region.page === 'number' ? Math.floor(region.page) : NaN
      // `span` is the container model; a legacy payload with `w` is reduced to it so an old cached
      // snapshot still boots instead of dropping the group.
      const span = typeof region.span === 'number' ? region.span : region.w
      if (!Number.isFinite(page) || page < 0 || typeof span !== 'number' || span < 1) continue
      prefs.regions.push({
        id: region.id,
        name: typeof region.name === 'string' ? region.name : '',
        page,
        span: Math.max(1, Math.floor(span)),
        ...(region.collapsed === true ? { collapsed: true } : {}),
      })
    }
  }
  if (typeof obj.groups === 'object' && obj.groups !== null) {
    for (const [cid, rid] of Object.entries(obj.groups as Record<string, unknown>)) {
      if (typeof cid === 'string' && typeof rid === 'string' && rid) prefs.groups[cid] = rid
    }
  }
  if (Array.isArray(obj.order)) {
    prefs.order = obj.order.filter((id): id is string => typeof id === 'string')
  }
  if (Array.isArray(obj.pages)) {
    prefs.pages = obj.pages.map((name) => (typeof name === 'string' ? name : ''))
  }

  return prefs
}

export function loadPrefs(): PanelPrefs {
  // A static export embeds the wall config: use it synchronously so the first frame already has the
  // exported layout/theme (localStorage is only the live app's cold-start cache).
  const staticConfig = (window as unknown as { __IHUB_STATIC__?: { wall?: { config?: unknown } } })
    .__IHUB_STATIC__?.wall?.config
  if (staticConfig) return sanitizePrefs(staticConfig)
  try {
    return sanitizePrefs(JSON.parse(window.localStorage.getItem(PANEL_PREFS_KEY) ?? 'null'))
  } catch {
    // private mode / storage disabled / hand-broken JSON: treat as "no preferences"
    return { ...DEFAULT_PREFS }
  }
}

export function savePrefs(prefs: PanelPrefs): void {
  try {
    window.localStorage.setItem(PANEL_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // cannot persist: prefs still apply for this session, only a reload falls back to defaults
  }
}

/**
 * A change the backend has not confirmed yet (a closed window, a crashed backend, a lost write).
 *
 * The **version we had loaded** is stored with it, not a bare flag: the retry on the next boot sends
 * that `base_version`, so if the file was hand-edited in the meantime the YAML half is left alone and
 * only the coordinates (the half the files cannot have changed behind our back) are pushed. A plain
 * flag would mean "clobber whatever is in the file".
 */
export function markPrefsPending(baseVersion: string): void {
  try {
    window.localStorage.setItem(PANEL_PENDING_KEY, baseVersion || '1')
  } catch {
    /* nothing to do: the write itself is still attempted */
  }
}

export function clearPrefsPending(): void {
  try {
    window.localStorage.removeItem(PANEL_PENDING_KEY)
  } catch {
    /* ignore */
  }
}

/** Whether the cache↔file decision already happened in this browser */
export function prefsMigrated(): boolean {
  try {
    return window.localStorage.getItem(PANEL_MIGRATED_KEY) === '1'
  } catch {
    return false
  }
}

export function markPrefsMigrated(): void {
  try {
    window.localStorage.setItem(PANEL_MIGRATED_KEY, '1')
  } catch {
    /* ignore */
  }
}

/**
 * Whether a config still looks like the untouched template — the test for "this file has never held
 * anything": a fresh install, or the first read after an upgrade (which creates it).
 */
export function wallConfigIsPristine(config: {
  theme: string
  skin?: string
  packing: string
  sizes: Record<string, unknown>
  hidden: unknown[]
  layout: Record<string, unknown>
  folders: unknown[]
  regions?: unknown[]
  groups?: Record<string, unknown>
  pages: unknown[]
  order: unknown[]
}): boolean {
  return (
    config.theme === 'dark' &&
    (config.skin ?? 'ihub') === 'ihub' &&
    config.packing === 'compact' &&
    Object.keys(config.sizes).length === 0 &&
    config.hidden.length === 0 &&
    Object.keys(config.layout).length === 0 &&
    config.folders.length === 0 &&
    (config.regions ?? []).length === 0 &&
    Object.keys(config.groups ?? {}).length === 0 &&
    config.pages.length === 0 &&
    config.order.length === 0
  )
}

/** Whether these prefs say anything beyond the factory baseline (i.e. are worth migrating) */
export function prefsHaveContent(prefs: PanelPrefs): boolean {
  return (
    prefs.theme !== DEFAULT_PREFS.theme ||
    prefs.skin !== DEFAULT_PREFS.skin ||
    prefs.packing !== DEFAULT_PREFS.packing ||
    Object.keys(prefs.sizes).length > 0 ||
    prefs.hidden.length > 0 ||
    Object.keys(prefs.layout).length > 0 ||
    prefs.folders.length > 0 ||
    prefs.regions.length > 0 ||
    Object.keys(prefs.groups).length > 0
  )
}

/** The `base_version` of the unconfirmed change, or `null` when there is nothing to retry */
export function prefsPending(): string | null {
  try {
    return window.localStorage.getItem(PANEL_PENDING_KEY) || null
  } catch {
    return null
  }
}

/**
 * The write shape for `POST /api/dashboard/wall`: the app-owned state plus the YAML fields the UI is
 * allowed to change. `order` stays out — it belongs to the file's author, and echoing it back would let
 * a stale page reorder a hand-curated list. `pages` **is** writable: editing pages is a wall action.
 */
export function toWallSnapshot(prefs: PanelPrefs): Omit<WallConfig, 'order'> {
  return {
    theme: prefs.theme,
    skin: prefs.skin,
    packing: prefs.packing,
    pageMode: prefs.pageMode,
    pageNav: prefs.pageNav,
    pageNavAlign: prefs.pageNavAlign,
    pageLabel: prefs.pageLabel,
    pageRows: prefs.pageRows,
    sizes: { ...prefs.sizes },
    hidden: [...prefs.hidden],
    layout: { ...prefs.layout },
    folders: prefs.folders.map((f) => ({ ...f, memberIds: [...f.memberIds] })),
    // Regions travel as one list: the backend splits names into wall.yaml and boxes into wall.layout.json
    regions: prefs.regions.map((r) => ({ ...r })),
    // Membership goes to the YAML half (`cells[].group`), the boxes to the layout half
    groups: { ...prefs.groups },
    // Pages are the user's: adding an empty one, renaming, deleting or reordering all write back here
    pages: [...prefs.pages],
  }
}
