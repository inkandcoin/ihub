/**
 * Groups (titled frames) on the wall — **a group is a container, not a rectangle drawn behind some
 * cards**.
 *
 * Why this module exists, in one paragraph. The previous model stored a rectangle for the frame
 * (`regions[].x/y/w/h`) *and* a rectangle for every card in page coordinates, then spent thirteen
 * functions keeping the two in agreement: clamp the cards into the frame, grow the frame to hold the
 * cards, stack the frames so the grown ones do not overlap, shift everything by a title band, and
 * re-derive that band from the *compacted* row rather than the stored one. Each of those was a place
 * where the two rectangles could disagree, and every bug we shipped was one of them disagreeing
 * (`grp-media` at `h: 1` with six members drew three cards on the same cell).
 *
 * Here there is only **one** rectangle: the card's, and it is *local to its group*. A group's size is
 * whatever its contents are, so "the frame is too small for its cards" is not a bug to fix — it is a
 * sentence that cannot be written.
 *
 * The model:
 *
 *   page  = a 12-column CSS Grid of blocks, in document order, `align-items: start`
 *   block = one group (or the page's loose cards), spanning `span` columns
 *   card  = `x/y/w/h` **inside its block**; a 6-column group numbers its columns 0..5
 *
 * Every visual behaviour we want then falls out of the layout engine rather than out of arithmetic:
 *
 *   * two groups side by side — both span 6, they land on one line;
 *   * a group is as tall as its own contents, not the page's — `align-items: start`;
 *   * folding frees only the rows nobody else is using — the line shrinks to its tallest remaining
 *     block, which is exactly "fold the 5-row group and nothing below moves, fold the 6-row one and
 *     everything below rises by one row";
 *   * the title costs no grid row — it is inside the block, above its own grid.
 *
 * What is left for JavaScript is the one thing CSS cannot do: deciding **where a card goes** when two
 * cards want the same cell. That is `settleGroup`, and it works on a handful of local rows — no pages,
 * no bands, no frames.
 */

/** A block of the page: one group, spanning `span` of the page's 12 columns. */
export interface WallGroup {
  id: string
  /** Shown in the block's header; empty renders as "unnamed" */
  name: string
  page: number
  /** Columns of the page grid this group spans (1..12). Two groups share a line when they add up. */
  span: number
  /** Folded: only the header bar is drawn, the cards are not rendered */
  collapsed?: boolean
}

/**
 * Where one card sits. `group` names its block; `x/y/w/h` are then coordinates of **that block's own
 * grid**, not the page's.
 *
 * `group: null` means the card is loose on the page and belongs to the page's implicit trailing block,
 * which spans all 12 columns and draws no header.
 */
export interface GroupEntry {
  /** The card this entry places. Carried here so a settled list is directly renderable. */
  id: string
  group: string | null
  x: number
  y: number
  w: number
  h: number
}

/** The id of the page's implicit block for cards that belong to no group. */
export const LOOSE_GROUP = ''

/** Page grid is 12 columns wide at the base breakpoint (same ruler as the old absolute grid). */
export const PAGE_COLS = 12

/** The block a card is drawn in: its group, or the loose block. */
export function blockOf(entry: GroupEntry): string {
  return entry.group ?? LOOSE_GROUP
}

/**
 * Columns available inside a block: the group's span, or **the whole page** for the loose block.
 *
 * The page's width has to be passed in — defaulting to `PAGE_COLS` (12) made the loose block a
 * twelve-column world on a three-column phone, so a card stored at `x: 3` looked legal, was never moved,
 * and drew on top of the neighbour that spanned the whole row (measured at 390px: CouchDB and the 服务
 * icon on the same cell).
 */
export function blockCols(blockId: string, groups: readonly WallGroup[], cols = PAGE_COLS): number {
  if (blockId === LOOSE_GROUP) return Math.max(1, cols)
  return groups.find((g) => g.id === blockId)?.span ?? Math.max(1, cols)
}

const collides = (a: GroupEntry, b: GroupEntry) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Place one block's cards so none of them overlap, in **local** coordinates.
 *
 * Order is `(y, x)`, so the wall keeps its reading order and a card only moves when it actually
 * collides with something already placed. A colliding card first floats **up** (that is `compact`
 * packing), then takes the first free cell below — never a cell that is occupied, and never above where
 * it was put. Width is clamped into the block; height is never changed, because silently shrinking a
 * card the user sized is worse than a taller block.
 *
 * `compact: false` (`free` packing) keeps every card where it was put and only pushes real overlaps
 * apart.
 */
export function settleGroup(
  entries: readonly GroupEntry[],
  cols: number,
  compact = true,
  /**
   * Ignore the stored columns and lay the cards out as a list (first-fit from the top-left).
   *
   * Set at the non-base breakpoints, where the coordinates are a **derived** view: they were produced by
   * scaling the 12-column layout, and rounding puts cards on halves and thirds of a column, so rows
   * start at different offsets and read as random (reported at 764px: the 开发工具 group had one row
   * starting at the left and the next one pushed right). The base breakpoint keeps the stored columns,
   * because that is the user's real layout and a drag has to survive a reload.
   */
  reflow = false,
): GroupEntry[] {
  const width = Math.max(1, cols)
  const ordered = [...entries].sort((a, b) => a.y - b.y || a.x - b.x)
  const placed: GroupEntry[] = []
  for (const raw of ordered) {
    const w = Math.max(1, Math.min(raw.w, width))
    const h = Math.max(1, raw.h)
    const x0 = Math.max(0, Math.min(raw.x, width - w))
    const y0 = Math.max(0, raw.y)
    let x = x0
    let y = y0
    // Float up while the row above is free (`compact` only, and never above where it was put). Vertical
    // compaction is the whole of `compact`: a card keeps its column.
    if (compact) {
      while (y > 0 && !placed.some((p) => collides({ ...raw, x, y: y - 1, w, h }, p))) y -= 1
    }
    // **Staying put wins**: a card whose own cell is still free keeps its exact column, so a layout the
    // user dragged by hand is not reshuffled — and a drag to a chosen column survives (measured: a card
    // dragged from column 0 to 3 came back to 0 when this always re-flowed from the top-left).
    if (reflow || placed.some((p) => collides({ ...raw, x, y, w, h }, p))) {
      // It has to move, so it moves **left first**: first-fit from the block's top-left, which is what
      // keeps every row starting at the same edge. Keeping the old column while pushing a card down is
      // what made a narrow window look random — first card on the left, the next two pushed to the
      // right on their own rows (reported from the 开发工具 group at 764px).
      x = 0
      y = 0
      let guard = 0
      while (guard < 400) {
        if (!placed.some((p) => collides({ ...raw, x, y, w, h }, p))) break
        guard += 1
        if (x + 1 <= width - w) x += 1
        else {
          x = 0
          y += 1
        }
      }
    }
    placed.push({ ...raw, x, y, w, h })
  }
  return placed
}

/** Rows a block needs: one past its lowest card, and at least 1 so an empty block is still a cell. */
export function blockRows(entries: readonly GroupEntry[]): number {
  return Math.max(1, ...entries.map((e) => e.y + e.h))
}

/**
 * Lines of the page grid: groups flow in document order and wrap when the next one does not fit.
 *
 * This mirrors what the browser does with `grid-column: span N` + `grid-auto-flow: row`. It is computed
 * here as well because a few things need to know a block's line **before** layout (the drop target
 * while dragging, and the tests). If the two ever disagree the tests fail, which is the point.
 */
export function pageLines(
  groups: readonly WallGroup[],
  page: number,
  cols = PAGE_COLS,
): WallGroup[][] {
  const lines: WallGroup[][] = []
  let line: WallGroup[] = []
  let used = 0
  for (const g of groups.filter((x) => x.page === page)) {
    const span = Math.max(1, Math.min(g.span, cols))
    if (used + span > cols && line.length > 0) {
      lines.push(line)
      line = []
      used = 0
    }
    line.push({ ...g, span })
    used += span
  }
  if (line.length > 0) lines.push(line)
  return lines
}

/**
 * Reorder one page's groups by dropping `sourceId` into `targetId`'s slot. Only entries on the same
 * page move; other pages keep their slots in the array untouched (the global list is what `wall.yaml`'s
 * `regions:` preserves, and both the YAML names and the layout boxes travel in this order).
 */
export function reorderRegions<T extends { id: string; page: number }>(
  regions: readonly T[],
  sourceId: string,
  targetId: string,
): T[] {
  const source = regions.find((r) => r.id === sourceId)
  const target = regions.find((r) => r.id === targetId)
  if (!source || !target || sourceId === targetId || source.page !== target.page) return [...regions]
  const positions = regions
    .map((r, index) => (r.page === source.page ? index : -1))
    .filter((index) => index >= 0)
  const list = positions.map((index) => regions[index])
  const from = list.findIndex((r) => r.id === sourceId)
  const to = list.findIndex((r) => r.id === targetId)
  if (from < 0 || to < 0) return [...regions]
  const [moved] = list.splice(from, 1)
  list.splice(to, 0, moved)
  const next = [...regions]
  positions.forEach((slot, index) => {
    next[slot] = list[index]
  })
  return next
}

/**
 * Move one group to another page, appending it after that page's existing groups. The caller updates
 * the carried cards' layout page in the same state update.
 */
export function moveRegionToPage<T extends { id: string; page: number }>(
  regions: readonly T[],
  id: string,
  page: number,
): T[] {
  const source = regions.find((r) => r.id === id)
  if (!source || source.page === page) return [...regions]
  const without = regions.filter((r) => r.id !== id)
  let insertAt = without.length
  for (let i = without.length - 1; i >= 0; i -= 1) {
    if (without[i].page === page) {
      insertAt = i + 1
      break
    }
  }
  const next = [...without]
  next.splice(insertAt, 0, { ...source, page })
  return next
}

/**
 * Move a card between blocks: coordinates are **re-based**, not copied. A card at column 4 of a
 * 12-column group that joins a 6-column group lands at column 4 of 6. Keeping the old number would
 * silently put it outside its new block.
 */
export function rebaseEntry(entry: GroupEntry, fromCols: number, toCols: number): GroupEntry {
  const w = Math.max(1, Math.min(entry.w, toCols))
  if (fromCols <= 0 || fromCols === toCols) return { ...entry, w }
  const x = Math.round((entry.x / fromCols) * toCols)
  return { ...entry, w, x: Math.max(0, Math.min(toCols - w, x)) }
}

/** Everything one page needs, in the order it is drawn. */
export interface PagePlan {
  /** Blocks in document order, grouped by the line they sit on */
  lines: WallGroup[][]
  /** Cards of each block, already settled, in local coordinates (keyed by block id) */
  members: Map<string, GroupEntry[]>
  /** Rows each block needs (its cards' extent, floored at 1) */
  rows: Map<string, number>
}

/**
 * The whole page, resolved: which blocks sit on which line, where every card goes inside its block, and
 * how many rows each block needs. This is the **single** function the renderer asks — there is no
 * second opinion anywhere.
 */
export function planPage(
  groups: readonly WallGroup[],
  entries: Record<string, GroupEntry>,
  page: number,
  opts: { compact?: boolean; cols?: number; reflow?: boolean } = {},
): PagePlan {
  const cols = opts.cols ?? PAGE_COLS
  const compact = opts.compact ?? true
  const onPage = groups.filter((g) => g.page === page)
  const known = new Set(onPage.map((g) => g.id))
  const byBlock = new Map<string, GroupEntry[]>()
  for (const [id, entry] of Object.entries(entries)) {
    // A card declared for a group that is not on this page is drawn as loose rather than vanishing: a
    // missing frame must never make a card invisible.
    const block = entry.group && known.has(entry.group) ? entry.group : LOOSE_GROUP
    const item = { ...entry, id }
    const list = byBlock.get(block)
    if (list) list.push(item)
    else byBlock.set(block, [item])
  }
  const members = new Map<string, GroupEntry[]>()
  const rows = new Map<string, number>()
  for (const [block, list] of byBlock) {
    const settled = settleGroup(list, blockCols(block, onPage, cols), compact, !!opts.reflow)
    members.set(block, settled)
    rows.set(block, blockRows(settled))
  }
  return { lines: pageLines(onPage, page, cols), members, rows }
}
