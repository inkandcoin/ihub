// Types and call wrappers for the backend API. Every request goes through /api; the frontend never
// talks to the shell directly.
//
// The transport conventions (timeout / self-heal / retry / error classification) all live in
// `request()` below; each endpoint only declares its path, method and timeout. What reaches the UI
// is always an ApiError carrying a hint.
import { t } from './i18n'
import { apiUrl } from './backendUrl'
import type { LauncherCommand } from './commandPalette'
import { isTauri, tauriBridge } from './tauriBridge'

export type Tool = {
  id: string
  name: string
  icon: string
  description: string
  ready: boolean
  status: string
  keywords?: string
  /** Set when the plugin ships its own screen (`presentation.panel`); rendered in an iframe. */
  panel?: string
  /** Set when the tool declares a launcher-runnable CLI face (`faces.cli.command`). */
  command?: string
}

/** One catalog entry behind `GET /api/commands` (see `commandPalette.ts` for the model). */
export type LauncherCommandEntry = LauncherCommand

/** The result of one launcher command run: the API call succeeded, the **command** may have failed. */
export type CommandRunResult = {
  ok: boolean
  exit: number
  command: string
  sub: string
  argv: string[]
  /** captured stdout (JSON when the handler printed JSON) */
  text: string
  stderr: string
  /** stdout parsed as JSON, when it was JSON */
  data: unknown
  error: string
  hint: string
  truncated: boolean
  duration_ms: number
}

/* ------------------------------------------------------------------ *
 * Wall (/api/dashboard/*, contract in api-contract.md)
 *
 * The unit of the API is a "cell": all fetching lives in backend adapters, so this layer only
 * receives already-computed cells. The tri-state and staleness judgement (status / staleness) are
 * computed server-side; the frontend only renders them and never recomputes.
 * ------------------------------------------------------------------ */

/* —— RSS feeds (ihub/server/adapters/rss.py) ——
   One feed = one wall cell (`rss.<id>`). `url` comes back verbatim: the panel must be able to
   edit it. */
export type RssFeed = {
  id: string
  title: string
  url: string
  enabled: boolean
  /** max items fetched per feed */
  limit: number
  /** items fetched last time (0 = never fetched) */
  items: number
  /** site home page (only known once a fetch has succeeded) */
  site: string
  /** ISO timestamp; null = never fetched successfully */
  fetched_at: string | null
  /** human-readable failure (null = fine) */
  error: { message: string; hint: string } | null
}

export type RssList = {
  ok: true
  feeds: RssFeed[]
  total: number
  refresh: number
  config_path: string
  live: boolean
}

export type RssItem = {
  title: string
  href: string
  published_at: string | null
  published_text: string
}

export type RssItems = {
  ok: true
  feed: string
  title: string
  site: string
  fetched_at: string | null
  items: RssItem[]
}

export type CellStatus = 'ok' | 'warn' | 'alert'
export type CellZone = 'todo' | 'status'
/** fresh = up to date; stale = past stale_after (dimmed); expired = past 3×stale_after */
export type CellStaleness = 'fresh' | 'stale' | 'expired'

export type CellDetailItem = {
  text: string
  /** optional: without it only the text is shown, never a fake link */
  href?: string
  /** optional: favicon or icon URL rendered before the text */
  icon?: string
}

export type CellSourceError = {
  message: string
  hint: string
}

/** One cell (contract §3.1: 11 on-screen fields + optional server-computed fields) */
/** One cell's numeric history: `v` is oldest-first, scaled to `u` (`%`, `G`, `K/s`, or empty) */
export type CellSeries = {
  u: string
  from: number
  to: number
  v: number[]
}

export type HistoryResult = {
  ok: true
  points: number
  series: Record<string, CellSeries>
}

export type Cell = {
  id: string
  title: string
  status: CellStatus
  summary: string
  updated_at: string
  href: string
  zone: CellZone
  order: number
  /** cells with false still appear in the API and are hidden by the frontend (M6 makes visibility configurable) */
  enabled: boolean
  stale_after: number
  source: string
  staleness?: CellStaleness
  age_seconds?: number
  source_error?: CellSourceError | null
  last_attempt_at?: string
  detail?: CellDetailItem[]
  /** Optional display extras (contract §3.4): a label→value metric row, and a per-cell icon URL */
  blocks?: { label: string; value: string; tone?: 'ok' | 'warn' | 'alert'; valueOnly?: boolean }[]
  /** Optional override for how many blocks are shown on the wall (1..8) */
  max_blocks?: number
  icon?: string
  /** `icon` = draw this cell as an icon tile (homepage's iconsOnly bookmarks) */
  variant?: 'icon'
  /**
   * A card that draws itself: plugin-supplied HTML, rendered in a sandbox with no origin and no network
   * (see `components/EmbedCard.tsx` and `docs/plugin-trust.md`). Data arrives over `postMessage`.
   */
  embed?: { html: string; height?: number; data?: unknown }
  /** two-letter badge for an icon tile (`abbr`) */
  abbr?: string
}

/** Envelope of GET /api/dashboard/cells */
export type CellListResult = {
  ok: true
  generated_at: string
  /** seconds until the server allows the next refresh; polling aligns its rhythm with it */
  next_refresh_in: number
  total: number
  count: number
  cells: Cell[]
}

/** One entry of the wall config's `layout` map: page + in-page grid coordinates (12-column base) */
export type WallLayoutEntry = {
  page: number
  x: number
  y: number
  w: number
  h: number
}

/** An icon folder (icons only, and only the app creates these) */
export type WallFolder = { id: string; name: string; memberIds: string[] }

/**
 * A **group**: a titled container of cards on one page.
 *
 * It has no coordinates of its own beyond `span` — how many of the page's 12 columns it takes. Its place
 * is document order and its height is whatever its cards need, so there is nothing to drag and nothing
 * that can disagree with its contents. Two groups sit side by side when their spans add up to 12.
 *
 * Names live in `wall.yaml` (`regions:`), `span` and `collapsed` in `wall.layout.json`.
 */
export type WallRegion = {
  id: string
  name: string
  page: number
  /** Columns of the page grid this group spans (1..12) */
  span: number
  collapsed?: boolean
}

/**
 * The wall's presentation config = `~/.ihub/wall.yaml` (people + agents: theme, pages, order, size
 * tiers, hidden ids) merged with `~/.ihub/wall.layout.json` (the app: drag coordinates, folders).
 * `order` and `pages` are read-only for the UI: they are the file's own declarations.
 */
export type WallConfig = {
  theme: 'dark' | 'light'
  /** Colour skin on top of the mode (`ihub` / `moss` / `cyber` / `sublucis` / `vermilion`) */
  skin?: 'ihub' | 'moss' | 'cyber' | 'sublucis' | 'vermilion'
  packing: 'compact' | 'free'
  /** `fixed` = a page holds `pageRows` rows and spills into the next page; `free` = it grows and scrolls */
  pageMode: 'fixed' | 'free'
  /** Where the page switcher sits (a fixed position either way) */
  pageNav: 'top' | 'bottom'
  /** Horizontal alignment of the page switcher (`center` or `left`) */
  pageNavAlign?: 'center' | 'left'
  /** Page tab label mode (`number` or `name`) */
  pageLabel?: 'number' | 'name'
  /** Rows per page in `fixed` mode; 0 = as many as the window fits */
  pageRows: number
  sizes: Record<string, string>
  hidden: string[]
  layout: Record<string, WallLayoutEntry>
  folders: WallFolder[]
  /** Groups on the wall (see `WallRegion`) */
  regions: WallRegion[]
  /** Declared membership: card id → region id (`cells[].group` in wall.yaml). Not derived from coords. */
  groups: Record<string, string>
  /** page names from `pages:` (their count is the minimum page count) */
  pages: string[]
  /** ids in `cells:` order: they come first when the wall packs itself */
  order: string[]
}

export type WallResult = {
  ok: true
  /** changes whenever either file changes; send it back as `base_version` on a write */
  version: string
  config: WallConfig
  /** hand-edit problems (a YAML syntax error, an unknown size tier), shown next to the wall */
  warnings: string[]
  paths: { yaml: string; layout: string }
}

/* —— User-declared cards (`services` / `links`, homepage's YAML shape) ——
   One entry = one wall cell (`svc.<id>` / `link.<id>`). The panel edits the same YAML file the CLI and
   a hand edit touch; `widget` is opaque here on purpose — the backend decides which types exist. */

export type CardEntry = {
  id: string
  title: string
  href: string
  description: string
  icon: string
  abbr: string
  enabled: boolean
  group: string
  /** reachability check: TCP connect (a URL, a host, or host:port) */
  ping: string
  /** URL check: HTTP status + latency */
  monitor: string
  widgets: {
    type: string
    url: string
    mappings: { field: string; label: string; unit?: string; format?: string }[]
    rules?: unknown[]
    hide_errors?: boolean
  }[]
}

export type CardGroup = { name: string; entries: CardEntry[] }

export type CardListResult = {
  ok: true
  groups: CardGroup[]
  total: number
  warnings: string[]
  config_path: string
}

/** One probe round-trip for a single entry (the "test" button) */
export type CardProbeResult = {
  ok: true
  id: string
  card: CardEntry
  result: { ok?: boolean; status?: string; summary?: string; detail?: { text: string }[] }
}

export type SnapshotTotals = { ok: number; warn: number; alert: number }

export type SnapshotSummary = {
  id: string
  captured_at: string
  cell_count: number
  totals: SnapshotTotals
  flagged: boolean
}

export type SnapshotListResult = {
  ok: true
  snapshots: SnapshotSummary[]
  has_more: boolean
}

export type SnapshotDetailResult = {
  ok: true
  snapshot: SnapshotSummary & { cells: Cell[] }
}

/* ------------------------------------------------------------------ *
 * Scheduled jobs (/api/scheduler/*)
 *
 * The unit is a "job": scheduling, due checks, subprocess execution and state all live in the
 * backend (ihub/server/adapters/_scheduler.py). The UI only reads the tri-state and one-liner
 * computed by job_view; "run now" triggers a single run (without changing the config).
 * ------------------------------------------------------------------ */

export type JobView = {
  id: string
  title: string
  description: string
  /** human-readable schedule, e.g. "daily 08:30", "every 6 hours", "cron 30 8 * * *" */
  schedule: string
  enabled: boolean
  critical: boolean
  ready: boolean
  ready_reason: string
  status: CellStatus
  summary: string
  detail: CellDetailItem[]
  updated_at: string | null
  next_due: string | null
  last_run: JobRun | null
  fail_streak: number
  href: string
  /** whether the job declares a report_path (then the panel can show its report) */
  report: boolean
  source_error: CellSourceError | null
}

export type JobRun = {
  job: string
  /** schedule = timer; manual = "run now" in the UI; cli = command line */
  trigger: string
  status: 'ok' | 'fail' | 'timeout' | 'error'
  started_at: string
  finished_at: string
  duration_ms: number
  exit_code: number | null
  timed_out: boolean
  error: string
  /** only the last 400 chars, kept for failures (job scripts must not print credentials) */
  out_tail: string
}

export type SchedulerOverview = {
  ok: true
  /** master switch (schedule.json's enabled) */
  enabled: boolean
  tick_seconds: number
  /** whether the tick thread is running (true as soon as the backend is up and read once) */
  started: boolean
  config_path: string
  runs_path: string
  now: string
  jobs: JobView[]
}

export type JobRunListResult = { ok: true; runs: JobRun[] }
export type JobRunResult = { ok: true; run: JobRun; job: JobView }

export type ApiErrorKind =
  /** the backend did not answer within the timeout (the request went out, no response came back) */
  | 'timeout'
  /** cannot reach the backend (nothing listening on the port / refused / connection dropped) */
  | 'network'
  /** the backend answered, but the status code or body says this was a failed call */
  | 'http'
  /** other locally constructed errors (JSON parse failures, …) */
  | 'backend'

export class ApiError extends Error {
  hint: string
  kind: ApiErrorKind
  status?: number
  constructor(message: string, hint = '', kind: ApiErrorKind = 'backend', status?: number) {
    super(message)
    this.hint = hint
    this.kind = kind
    this.status = status
  }
}

/** default per-request cap. Local loopback normally answers in milliseconds — beyond this the backend is stuck */
const DEFAULT_TIMEOUT_MS = 15_000
/** retry count and backoff for idempotent (GET) requests */
const GET_RETRIES = 2
const RETRY_BACKOFF_MS = [400, 1200]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One in-flight `backend_ensure` shared by every failing request. A cold start fires several
 * requests at once (tools, wall config, cells, settings); without this each one would call into
 * the shell and queue behind the same launch lock.
 */
let revivePromise: Promise<unknown> | null = null
function reviveBackend(): Promise<unknown> {
  if (revivePromise) return revivePromise
  const pending = tauriBridge.backendEnsure().catch(() => null)
  revivePromise = pending
  void pending.then(() => {
    if (revivePromise === pending) revivePromise = null
  })
  return pending
}

export type RequestOptions = {
  /** per-request cap (ms) */
  timeoutMs?: number
  /** retry count (GET only by default; writes are never auto-retried to avoid duplicate side effects) */
  retries?: number
  /** disables "let the desktop shell bring the backend up, then retry once" (on by default in the desktop app) */
  revive?: boolean
  /**
   * `fetch(keepalive)`: lets a write survive the page being closed (the wall flushes its last snapshot
   * on `pagehide`). Bodies must stay small — a wall snapshot is a few KB.
   */
  keepalive?: boolean
}

/**
 * The single backend entry point: **timeout → failure classification → self-heal → retry →
 * human-readable error**.
 *
 * Three layers, and the order must not be reversed:
 *   1. Timeout / cannot connect = a self-healable transport failure: on desktop, call
 *      `backend_ensure` first so the shell brings the backend up on demand, then try once more
 *      (a crashed backend needs no app restart — the next request revives it);
 *   2. only if that still fails, retry with backoff (GET only: retrying a write could duplicate
 *      it);
 *   3. if everything fails, throw ApiError: `message` is what happened, `hint` is what to do, and
 *      `kind` lets the caller branch on the failure type.
 * Errors the backend itself returns (`{ok:false,error,hint}`) are passed through as-is and never
 * retried — that is a business error, not a transport problem.
 */
async function request<T>(
  path: string,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const retries = options.retries ?? (method === 'GET' ? GET_RETRIES : 0)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let attempt = 0
  let revived = false

  for (;;) {
    try {
      return await once<T>(path, init, timeoutMs, options.keepalive === true)
    } catch (raw) {
      const err = raw instanceof ApiError ? raw : new ApiError(String(raw))
      const transient = err.kind === 'network' || err.kind === 'timeout'
      if (transient && !revived && options.revive !== false && isTauri()) {
        revived = true
        console.warn('backend request failed; asking the desktop shell to restart it:', err.message)
        await reviveBackend()
        continue
      }
      if (transient && attempt < retries) {
        await sleep(RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)])
        attempt += 1
        continue
      }
      throw err
    }
  }
}

async function once<T>(path: string, init: RequestInit, timeoutMs: number, keepalive = false): Promise<T> {
  const fullPath = apiUrl(path)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(fullPath, {
      headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      ...init,
      ...(keepalive ? { keepalive: true } : {}),
      signal: controller.signal,
    })
  } catch (e) {
    if (controller.signal.aborted) {
      throw new ApiError(
        t('api.timeout.title', { seconds: Math.round(timeoutMs / 1000), path: fullPath }),
        t('api.timeout.hint'),
        'timeout',
      )
    }
    throw new ApiError(
      t('api.network.title', { path: fullPath }),
      isTauri() ? t('api.network.hint.desktop') : t('api.network.hint.browser'),
      'network',
    )
  } finally {
    clearTimeout(timer)
  }

  let body: any = null
  try {
    body = await res.json()
  } catch {
    throw new ApiError(
      t('api.badResponse.title', { status: res.status }),
      t('api.badResponse.hint'),
      'http',
      res.status,
    )
  }
  if (!res.ok || body?.ok === false) {
    throw new ApiError(
      body?.error ?? t('api.requestFailed', { status: res.status }),
      body?.hint ?? '',
      'http',
      res.status,
    )
  }
  return body as T
}

export const api = {
  tools: () => request<{ tools: Tool[] }>('/api/tools'),
  health: () => request<{ version: string }>('/api/health', {}, { timeoutMs: 5_000 }),

  /* Launcher commands: the catalog is read-only; running one is a write (never auto-retried) */
  commands: () => request<{ ok: boolean; commands: LauncherCommandEntry[] }>('/api/commands'),
  // A command can touch the outside world (post a memo, mount a disk), so this call must never be
  // re-sent automatically: no retries and no "revive the backend" second attempt (that would run
  // the command twice). A transport failure is reported; the user decides whether to re-run.
  runCommand: (payload: { command: string; sub?: string; argv: string[] }) =>
    request<{ ok: boolean; result: CommandRunResult }>(
      '/api/commands/run',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 120_000, retries: 0, revive: false },
    ),

  /* Wall (4 read-only GET endpoints, see api-contract.md §4; no write calls) */
  // the first load also triggers server-side TTL fetches (concurrent probes + file scans), so the
  // timeout is relaxed to 30s
  dashboardCells: () => request<CellListResult>('/api/dashboard/cells', {}, { timeoutMs: 30_000 }),
  dashboardCell: (cellId: string) =>
    request<{ ok: true; generated_at: string; cell: Cell }>(
      `/api/dashboard/cells/${encodeURIComponent(cellId)}`,
      {},
      { timeoutMs: 30_000 },
    ),
  /** Mini trends for the wall: one request for every chartable cell (see `history_series`) */
  dashboardHistory: (points = 48) =>
    request<HistoryResult>(`/api/dashboard/history?points=${points}`, {}, { timeoutMs: 30_000 }),
  dashboardSnapshots: (opts: { limit?: number; before?: string; flagged?: boolean } = {}) => {
    const q = new URLSearchParams()
    if (opts.limit) q.set('limit', String(opts.limit))
    if (opts.before) q.set('before', opts.before)
    if (opts.flagged) q.set('flagged', 'true')
    const qs = q.toString()
    return request<SnapshotListResult>(`/api/dashboard/snapshots${qs ? `?${qs}` : ''}`)
  },
  dashboardSnapshot: (snapshotId: string) =>
    request<SnapshotDetailResult>(`/api/dashboard/snapshots/${encodeURIComponent(snapshotId)}`),
  // The wall's presentation config (theme / pages / order / sizes / hidden + drag coordinates).
  // File over app: this is the UI's read face of ~/.ihub/wall.yaml + ~/.ihub/wall.layout.json.
  dashboardWall: () => request<WallResult>('/api/dashboard/wall', {}, { timeoutMs: 20_000 }),
  // A write is a full snapshot (idempotent), so reviving a cold backend is safe — but it is never
  // retried blindly: `base_version` decides whether the YAML half may be overwritten.
  dashboardWallSave: (
    payload: { config: Omit<WallConfig, 'order' | 'pages'>; base_version?: string },
    options: { keepalive?: boolean } = {},
  ) =>
    request<WallResult>(
      '/api/dashboard/wall',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000, keepalive: options.keepalive },
    ),

  /* User-declared cards: routes only (no MCP face); both plugins share this shape */
  servicesList: () => request<CardListResult>('/api/services', {}, { timeoutMs: 20_000 }),
  servicesSave: (payload: Record<string, unknown>) =>
    request<{ ok: true; id: string; replaced: boolean; path: string }>(
      '/api/services',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000 },
    ),
  servicesRemove: (id: string) =>
    request<{ ok: true; id: string; removed: boolean }>(
      `/api/services/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  servicesProbe: (id: string) =>
    request<CardProbeResult>(`/api/services/${encodeURIComponent(id)}/probe`, {}, { timeoutMs: 40_000 }),
  linksList: () => request<CardListResult>('/api/links', {}, { timeoutMs: 20_000 }),
  linksSave: (payload: Record<string, unknown>) =>
    request<{ ok: true; id: string; replaced: boolean; path: string }>(
      '/api/links',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000 },
    ),
  linksRemove: (id: string) =>
    request<{ ok: true; id: string; removed: boolean }>(
      `/api/links/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  /* Scheduled jobs (the only write endpoint is "run now", and it does not change the config) */
  schedulerJobs: () => request<SchedulerOverview>('/api/scheduler/jobs', {}, { timeoutMs: 20_000 }),
  schedulerRuns: (job?: string, limit = 20) => {
    const q = new URLSearchParams()
    if (job) q.set('job', job)
    q.set('limit', String(limit))
    return request<JobRunListResult>(`/api/scheduler/runs?${q.toString()}`, {}, { timeoutMs: 20_000 })
  },
  // run now: wait synchronously for it to finish (a job's own timeout caps at 1 hour), so allow
  // plenty of time here
  schedulerRun: (jobId: string) =>
    request<JobRunResult>(
      `/api/scheduler/jobs/${encodeURIComponent(jobId)}/run`,
      { method: 'POST' },
      { timeoutMs: 3_600_000 },
    ),
  /* RSS feeds: one feed per wall cell (add/edit/delete all write ~/.ihub/rss.json) */
  rssList: (live = true) =>
    request<RssList>(`/api/rss?live=${live ? 'true' : 'false'}`, {}, { timeoutMs: 30_000 }),
  // fetching waits on the origin, so allow time (the backend caps each feed at 6s, sources run in
  // parallel)
  rssAdd: (payload: {
    url: string
    /** passing an existing id = edit that entry (the cell position is unchanged); otherwise one is derived from the hostname */
    id?: string
    title?: string
    limit?: number
    enabled?: boolean
  }) =>
    request<{ ok: true; saved: true; feed: RssFeed }>(
      '/api/rss/feeds',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 30_000 },
    ),
  rssRemove: (feedId: string) =>
    request<{ ok: true; removed: boolean; total: number }>(
      `/api/rss/feeds/${encodeURIComponent(feedId)}`,
      { method: 'DELETE' },
    ),
  rssRefresh: (feedId: string) =>
    request<{ ok: true; feed: RssFeed }>(
      `/api/rss/feeds/${encodeURIComponent(feedId)}/refresh`,
      { method: 'POST' },
      { timeoutMs: 30_000 },
    ),
  rssItems: (feedId: string, limit = 5) =>
    request<RssItems>(
      `/api/rss/items?feed_id=${encodeURIComponent(feedId)}&limit=${limit}`,
      {},
      { timeoutMs: 30_000 },
    ),

  /** self-contained HTML report produced by a job (raw body, not an {ok,...} envelope) */
  schedulerReport: async (jobId: string): Promise<string> => {
    const res = await fetch(
      apiUrl(`/api/scheduler/jobs/${encodeURIComponent(jobId)}/report`),
      { cache: 'no-store' },
    )
    const text = await res.text()
    if (!res.ok) {
      let message = t('api.report.readFailed', { status: res.status })
      let hint = ''
      try {
        const body = JSON.parse(text)
        if (body?.error) message = body.error
        if (body?.hint) hint = body.hint
      } catch {
        /* not JSON: use the status-code message */
      }
      throw new ApiError(message, hint, 'http', res.status)
    }
    return text
  },
}

/**
 * "Capsules in your library": every .html / .htm in one library directory (`capsules_dir`) is a
 * capsule — put the file in and it appears, delete it and it disappears. The file remains the truth;
 * `capsules.json` (backend-side) only *decorates* what the scan found, and `import` is an optional
 * front door that copies a file in (see `importCapsule`).
 *
 * Addresses come from the backend (the frontend never builds port or route shapes itself): `url`
 * is the shortest readable form, e.g. `http://127.0.0.1:8790/capsules/pinyin` — suffix completion
 * and directory-index detection both happen in the backend.
 */
/** Declared metadata for one capsule (the `capsules.json` overlay; every field optional) */
export type CapsuleMeta = {
  title?: string
  /** emoji / short label / https: URL / inlined `data:image/…` */
  icon?: string
  description?: string
  /** list order: lower shows first (the launcher / wall render the API order as-is) */
  order?: number
}

export type VaultCapsule = {
  /** capsule identity (directory-relative path or single file name): referenced by per-capsule settings */
  scope?: string
  /** whether this capsule currently uses an isolated origin */
  subdomains?: boolean
  /** path relative to capsules_dir: its identity in the URL (rename the file and the URL changes) */
  relpath: string
  /** file name */
  name: string
  /** absolute path (for humans only; never use it as a request address) */
  path: string
  /** path part of the shortest readable address; on name clashes it is an explicit path (the backend round-trips it before sending to confirm it resolves) */
  url_path: string
  /** absolute address that can be opened directly */
  url: string
  bytes: number
  mtime: number
  /**
   * Bookmark-style trio (like a browser bookmark; the backend extracts it from the file's <head>,
   * empty string when absent):
   * `title` display name (<title> → og:title → application-name; when empty the display layer
   * falls back to the file name);
   * `icon` (data: / https: verbatim, relative paths are already inlined as data:, so it can go
   * straight into <img src>);
   * `description` only feeds search keywords and does not change the subtitle (the subtitle stays
   * the in-library path — existing contract).
   */
  title?: string
  icon?: string
  description?: string
  /** raw declared fields from the overlay (empty when this capsule was never imported/edited): the
   * editor uses it to tell an override from a scraped value */
  meta?: CapsuleMeta
  /** which layer: user (your own library) | system (built-in examples shipped with the package) */
  source?: 'user' | 'system'
  /** whether that layer is writable (always false for the built-in layer: its first save is copied
   * into the user library, so the shipped file stays untouched) */
  writable?: boolean
  /** unique id, e.g. "system:hello/index.html" or "user:demo.html" */
  id?: string
  /** enabled/disabled state (default true) */
  enabled?: boolean
}

export type VaultCapsules = {
  capsules: VaultCapsule[]
  /** the capsule directory the backend actually uses (set only when the enabled layer really exists) */
  capsules_dir: string
  /** guide state (drives the UI): disabled / ok / configured but broken */
  configured: boolean
  problem: 'disabled' | 'missing' | 'not_dir' | 'unwritable' | null
  problem_detail: string
  /** the effective path (the explicit override, or the default location) — shown even when missing */
  configured_path: string
  /** explicit on/off switch (`settings.capsules_enabled`); default on */
  capsules_enabled?: boolean
  /** whether the directory exists yet: the default location is created on the first import/save */
  capsules_dir_exists?: boolean
  /** `capsules_dir` is empty = the default location (not an override) */
  using_default?: boolean
  /** where the library lives when not overridden (`<data folder>/capsules`) */
  default_capsules_dir?: string
  /** the default location (kept for older clients: same value as `default_capsules_dir`) */
  recommended_dir: string
  max_capsules: number
  max_bytes: number
  /** overlay entries whose file is gone (the manifest is pruned on the next metadata write) */
  stale_metadata?: number
  /** whether per-capsule isolated origins are enabled (the global default) */
  capsules_subdomains?: boolean
  /** per-capsule overrides */
  capsules_subdomains_overrides?: Record<string, boolean>
}

/** Result of `POST /api/capsules/import`: the copy landed in the user library (zero configuration)` */
export type ImportCapsuleResult = {
  ok: boolean
  relpath: string
  path: string
  capsules_dir: string
  bytes: number
  /** an existing file was overwritten (`replace: true`) */
  replaced: boolean
  /** the picked file already lived in the library: only metadata was recorded, nothing was copied */
  unchanged?: boolean
  capsule?: VaultCapsule | null
}

/** Result of `POST /api/capsules/ensure`: create the directory + write the config (done host-side; the UI never touches the fs) */
export type EnsureCapsulesResult = {
  ok: boolean
  capsules_dir: string
  stored: string
  created: boolean
  recommended: boolean
}

export const capsules = {
  /** scan the capsule directory; throws ApiError when the backend is down or capsules_dir is unset (the caller handles it) */
  list: async (): Promise<VaultCapsules> => {
    const res = await fetch(apiUrl('/api/capsules'), { cache: 'no-store' })
    if (!res.ok) throw new ApiError(t('api.capsules.listFailed', { status: res.status }))
    const data = (await res.json()) as Partial<VaultCapsules>
    return {
      capsules: data.capsules ?? [],
      capsules_dir: data.capsules_dir ?? '',
      configured: data.configured ?? false,
      problem: data.problem ?? null,
      problem_detail: data.problem_detail ?? '',
      configured_path: data.configured_path ?? '',
      capsules_enabled: data.capsules_enabled ?? true,
      capsules_dir_exists: data.capsules_dir_exists ?? false,
      using_default: data.using_default ?? true,
      default_capsules_dir: data.default_capsules_dir ?? data.recommended_dir ?? '',
      recommended_dir: data.recommended_dir ?? '',
      max_capsules: data.max_capsules ?? 0,
      max_bytes: data.max_bytes ?? 0,
      stale_metadata: data.stale_metadata ?? 0,
    }
  },

  /** one-click setup of a writable capsule library: create the directory (with parents) + write capsules_dir. No path = use the recommended location. */
  ensure: (path?: string): Promise<EnsureCapsulesResult> =>
    request<EnsureCapsulesResult>('/api/capsules/ensure', {
      method: 'POST',
      body: JSON.stringify(path ? { path } : {}),
    }),

  /** toggle a capsule's enabled state */
  toggle: (payload: { id?: string; relpath?: string; source?: string; enabled: boolean }) =>
    request<{ ok: boolean; id: string; enabled: boolean }>('/api/capsules/toggle', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /**
   * Import one capsule into the user library. Two transports, one backend writer:
   *   * desktop / anything with a path → `{ path }` (the shell's picker returns a real path)
   *   * plain browser (no fs access) → `{ filename, content }` read through `<input type=file>`
   * The library is created on demand, so importing needs no configuration first.
   */
  importCapsule: (payload: {
    path?: string
    filename?: string
    content?: string
    /** bytes as base64 (what a browser file picker produces); preferred over `content` so a
     * gb18030 page or a BOM is not damaged by a round trip through JSON text */
    content_base64?: string
    replace?: boolean
    meta?: CapsuleMeta
  }): Promise<ImportCapsuleResult> =>
    request<ImportCapsuleResult>(
      '/api/capsules/import',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 120_000 },
    ),

  /** declare name / icon / description / order for one capsule (`null` clears a field, `reset` the entry) */
  setMeta: (payload: {
    relpath: string
    reset?: boolean
    title?: string | null
    icon?: string | null
    description?: string | null
    order?: number | null
  }): Promise<{ ok: boolean; relpath: string; meta: CapsuleMeta }> =>
    request<{ ok: boolean; relpath: string; meta: CapsuleMeta }>('/api/capsules/meta', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  /** delete one capsule from the user library (a bundled capsule is refused: disable it instead) */
  remove: (payload: {
    relpath: string
    remove_data?: boolean
  }): Promise<{ ok: boolean; relpath: string; removed: string[]; kept_data: boolean }> =>
    request<{ ok: boolean; relpath: string; removed: string[]; kept_data: boolean }>(
      '/api/capsules/delete',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
}

/**
 * Settings (`settings.json`) — **editable from the web build too**.
 *
 * Why this exists: the only write path used to be the desktop shell (Tauri's `get_settings` /
 * `set_settings`); the browser build was read-only and the CLI had nothing at all — so the
 * capability switches (library path, app directory, PDF service address) could only be changed
 * inside the shell, which is just one of several frontends. The backend's `/api/settings` is a
 * third entry point with the same semantics (same validation implementation, see
 * `ihub/server/adapters/settings.py`), which is why this panel works in a plain browser too.
 *
 * Keys are **dotted paths**, identical to the shell's (`hotkeys.toggle_panel` /
 * `tray.close_behavior` / `capsules_dir` …). Available paths and enums come from the backend
 * schema; the frontend never hardcodes a list.
 * Passing `null` resets that key to its default; the backend validates everything before writing,
 * so a rejected write leaves the last valid content on disk.
 */
export type SettingsData = {
  version: number
  hotkeys: Record<string, string>
  tray: Record<string, string | boolean>
  capsules_dir: string
  /** per-capsule isolated origin (<slug>.localhost) */
  capsules_subdomains?: boolean
  /** per-capsule overrides: {scope: bool} (scope = directory-relative path / single file name) */
  capsules_subdomains_overrides?: Record<string, boolean>
  /** `host:port` a capsule page may fetch over plain http/ws (the CSP allowlist; https: is always on) */
  capsules_connect_hosts?: string[]
  /** plugin marketplace registry URL */
  plugins_registry_url?: string
  /** Master switch for the plugin marketplace: false = nothing is fetched, no install by id */
  plugins_marketplace?: boolean
  /**
   * Where a plugin panel runs: `subdomain` (default) serves it from its own origin
   * (`<id>.plugins.localhost`, own routes only), `off` puts it back on the host origin with the
   * host's privileges. See `docs/plugin-trust.md`.
   */
  panel_isolation?: 'subdomain' | 'off'
  /**
   * What the app calls itself — sidebar mark, page header and browser tab.
   * Empty = the built-in name (`DEFAULT_APP_NAME` in `appName.ts`), which is the default value, so a
   * rename never gets pinned into the file.
   */
  app_name?: string
  /**
   * Plugin config section (the open namespace from phase E): key = plugin id, value = that plugin's
   * own config object.
   * The host enforces the shape but does not validate key by key; field declarations and type
   * checks live in the manifest (`plugin.json`'s config section). The panel joins the inventory
   * from `GET /api/plugins` (declarations) with the values here.
   */
  plugins: Record<string, Record<string, unknown>>
}

export type SettingsSchema = {
  version: number
  keys: string[]
  hotkey_actions: { id: string; name: string; default_combo: string }[]
  tray_fields: string[]
  close_behaviors: string[]
  click_behaviors: string[]
  defaults: SettingsData
}

export type SettingsResult = {
  ok: true
  /** absolute path of the config file (shown in the UI so users know which file they are editing) */
  path: string
  settings: SettingsData
  schema: SettingsSchema
  /** human-readable explanation of "which keys are broken and used defaults this time" */
  warnings: string[]
}

export const settings = {
  read: () => request<SettingsResult>('/api/settings'),
  update: (key: string, value: unknown) =>
    request<{ ok: true; path: string; settings: SettingsData; changed: string[] }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ key, value }),
    }),
  /** no key = reset everything */
  reset: (key?: string) =>
    request<{ ok: true; path: string; settings: SettingsData; reset: string }>(
      '/api/settings/reset',
      { method: 'POST', body: JSON.stringify(key ? { key } : {}) },
    ),
}

/**
 * **Declarations** for plugin config sections (`GET /api/plugins`): each tool manifest's `config`
 * section (key / type / default / help).
 *
 * Why the declarations do not come from `/api/settings`: that response body must match
 * the `GET /api/settings` body (the verify-cli reconciliation assertion), while the
 * declarations live in plugin.json and are not data from the config file — hence this
 * non-reconciled endpoint. **Values** are still read only from `settings.plugins.<id>` and written
 * only through `PUT /api/settings`.
 */
export type PluginConfigField = {
  key: string
  /** declared type: str (default) / bool / int — the panel picks a control from it, the backend validates with it */
  type?: string
  default?: unknown
  help?: string
}

export type PluginConfigTool = {
  id: string
  name: string
  icon: string
  config: PluginConfigField[]
  /** the cell ids this plugin produces on the wall (used for per-plugin reconciliation) */
  tiles?: string[]
}

export type CapabilityTileOwner = {
  id: string
  name: string
  icon: string
  tiles?: string[]
}

export const pluginConfigs = {
  list: () =>
    request<{ ok: true; plugins: PluginConfigTool[]; capabilities?: CapabilityTileOwner[] }>(
      '/api/plugins',
    ),
}

/**
 * Plugin inventory (`GET /api/plugin-inventory`): core + installed external.
 *
 * Split from `pluginConfigs.list`: that one serves the **config panel** (what is installed, which
 * config keys each has); this one serves the **plugin manager UI** (it must show what is not
 * installed, which are core/third-party, and whether they can be removed).
 * The enable toggle writes `plugins.<id>._enabled`, the same semantics as the shell's settings page
 * and `ihub plugin enable/disable`.
 */
export type PluginEntry = {
  id: string
  name: string
  icon: string
  description: string
  /** core = shipped with the software (can be disabled, never uninstalled); third-party = installable and removable */
  kind: 'core' | 'third-party'
  installed: boolean
  enabled: boolean
  /** always false for core plugins (`ihub plugin remove` refuses) */
  uninstallable: boolean
  source: 'builtin' | 'config' | 'registry' | 'github' | 'local'
  version?: string
  repo?: string
  ref?: string
  pinned?: boolean
  installed_version?: string
  latest_version?: string
  update_available?: boolean
  /** a `disabled` escape-hatch marker exists in the directory (it outranks the config switch) */
  disabled_file?: boolean
  /** raw manifest text when it is broken (this entry cannot be loaded) */
  broken?: string
}

export type PluginCatalogEntry = {
  id: string
  name: string
  description: string
  author?: string
  version?: string
  repo?: string
  archive?: string
  pypi?: string
  subdir?: string
  ref?: string
  min_ihub?: string
  /** pre-rename spelling of `min_ihub`; still honoured by the backend's registry reader */
  min_yhub?: string
  installed: boolean
  installed_version?: string
  update_available?: boolean
  source?: string
}

export type PluginUpdate = {
  id: string
  source: string
  installed_version: string
  latest_version: string
  update_available: boolean
}

export const pluginInventory = {
  list: () =>
    request<{
      ok: true
      plugins: PluginEntry[]
      config_dir: string
      registry_url: string
    }>('/api/plugin-inventory'),
}

/**
 * Plugin manager writes (install by id / remove), the GUI side of `ihub plugin install|remove`.
 *
 * Through `request()` — i.e. an **absolute** base URL — like every other backend call: inside the
 * desktop shell the page's own origin is `tauri://localhost`, where a relative `/api/...` is answered
 * by the asset protocol with `index.html` + 200 (the shell renders "HTTP 200" as the failure).
 * `restart_required` is what the host actually did: the GUI rebuilds its registry in place (absent), a
 * CLI build has no live hook (true).
 */
export const pluginAdmin = {
  install: (id: string) =>
    request<{ ok: true; id: string; version?: string; source?: string; restart_required?: boolean }>(
      '/api/plugin-install',
      { method: 'POST', body: JSON.stringify({ id }) },
      { timeoutMs: 120_000 },
    ),
  remove: (id: string, purge = false) =>
    request<{
      ok: true
      id: string
      installed: false
      purged_config: boolean
      restart_required?: boolean
    }>('/api/plugin-remove', { method: 'POST', body: JSON.stringify({ id, purge }) }),
}

export const pluginCatalog = {
  list: (q = '', refresh = false) =>
    request<{ ok: true; plugins: PluginCatalogEntry[]; registry_url: string }>(
      `/api/plugin-catalog?q=${encodeURIComponent(q)}&refresh=${refresh ? 'true' : 'false'}`,
    ),
  updates: () => request<{ ok: true; updates: PluginUpdate[] }>('/api/plugin-updates'),
  install: (spec: string, opts: { force?: boolean; ref?: string } = {}) =>
    request<{ ok: true; id: string; version?: string; source?: string; restart_required?: boolean }>(
      '/api/plugin-install',
      { method: 'POST', body: JSON.stringify({ spec, ...opts }) },
    ),
  update: (id: string) =>
    request<{
      ok: true
      updated: { id: string; version?: string; restart_required?: boolean }[]
      skipped: { id: string; reason: string }[]
    }>('/api/plugin-update', { method: 'POST', body: JSON.stringify({ id }) }),
  updateAll: () =>
    request<{
      ok: true
      updated: { id: string; version?: string; restart_required?: boolean }[]
      skipped: { id: string; reason: string }[]
    }>('/api/plugin-update', { method: 'POST', body: JSON.stringify({ all: true }) }),
}

export interface VitalsPort {
  pid: number
  port: number
  address: string
  process: string
  uid: number | null
  protected: boolean
}

export interface VitalsProcessRow {
  pid: number
  cpu: number
  mem: number
  command: string
  name: string
  protected: boolean
}

export interface VitalsConfig {
  interval: number
  disk_path: string
  iface: string
  docker: boolean
  processes: number
}

export interface VitalsCardData {
  summary: string
  blocks: { label: string; value: string }[]
  detail: { text: string }[]
}

export interface VitalsSample {
  ts: number
  cpu: { user: number; sys: number; idle: number; percent: number } | null
  load: number[]
  cores: number | null
  mem: {
    total?: number
    used?: number
    free?: number
    compressed?: number
    wired?: number
    swap?: { total: number; used: number; free: number }
  } | null
  disk: { path: string; total: number; used: number; free: number; percent: number } | null
  net: { iface: string; rx_total: number | null; tx_total: number | null; rx: number | null; tx: number | null }
  battery: { present: boolean; percent?: number | null; state?: string; remaining?: string; ac?: boolean; cycles?: number; health?: number }
  processes: number
  top: VitalsProcessRow[]
  ports: VitalsPort[]
  docker: { running: number; paused: number; stopped: number; images: number } | null
  uptime?: number
}

export const vitalsApi = {
  snapshot: () =>
    request<{
      ok: true
      supported: boolean
      config: VitalsConfig
      path: string
      sample: VitalsSample
      cards: Record<string, VitalsCardData>
    }>('/api/vitals'),
  ports: () => request<{ ok: true; ports: VitalsPort[]; count: number }>('/api/vitals/ports'),
  killProcess: (pid: number, force = false) =>
    request<{ ok: true; pid: number; signal: string }>('/api/vitals/process/kill', {
      method: 'POST',
      body: JSON.stringify({ pid, force }),
    }),
  saveConfig: (cfg: Partial<VitalsConfig>) =>
    request<{ ok: true; config: VitalsConfig; path: string }>('/api/vitals/config', {
      method: 'POST',
      body: JSON.stringify(cfg),
    }),
}
