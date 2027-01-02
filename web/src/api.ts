// Lean Go HTTP API client for ihub (management writes protected by host management token).
import { getLang, t } from './i18n'
import { apiUrl } from './backendUrl'
import type { LauncherCommand } from './commandPalette'
import type { LauncherUsageState } from './frecency'

export type Tool = {
  id: string
  name: string
  icon: string
  app_icon?: string
  description: string
  ready: boolean
  status: string
  keywords?: string
  panel?: string
  quick_panel?: string
  accepts?: string[]
  command?: string
}

export type LauncherCommandEntry = LauncherCommand

export type CommandRunResult = {
  ok: boolean
  exit: number
  command: string
  sub: string
  argv: string[]
  text: string
  stderr: string
  data: unknown
  error: string
  hint: string
  truncated: boolean
  duration_ms: number
}

export type CellStatus = 'ok' | 'warn' | 'alert'
export type CellZone = 'todo' | 'status'
export type CellStaleness = 'fresh' | 'stale' | 'expired'

export type CellDetailItem = {
  text: string
  href?: string
  icon?: string
  description?: string
  href_lan?: string
  href_wan?: string
}

export type CellSourceError = {
  message: string
  hint: string
}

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
  enabled: boolean
  stale_after: number
  source: string
  staleness?: CellStaleness
  age_seconds?: number
  source_error?: CellSourceError | null
  last_attempt_at?: string
  pending?: boolean
  detail?: CellDetailItem[]
  blocks?: { label: string; value: string; tone?: 'ok' | 'warn' | 'alert'; valueOnly?: boolean }[]
  max_blocks?: number
  icon?: string
  variant?: 'icon'
  embed?: { html: string; height?: number; data?: unknown }
  abbr?: string
}

export type CellListResult = {
  ok: true
  generated_at: string
  next_refresh_in: number
  total: number
  count: number
  cells: Cell[]
}

export type WallLayoutEntry = {
  page: number
  x: number
  y: number
  w: number
  h: number
}

export type WallFolder = { id: string; name: string; memberIds: string[] }

export type WallRegion = {
  id: string
  name: string
  page: number
  span: number
  collapsed?: boolean
}

export type WallConfig = {
  theme: 'dark' | 'light'
  skin?: 'ihub' | 'moss' | 'cyber' | 'sublucis' | 'vermilion'
  packing: 'compact' | 'free'
  pageMode: 'fixed' | 'free'
  pageNav: 'top' | 'bottom'
  pageNavAlign?: 'center' | 'left'
  pageLabel?: 'number' | 'name'
  pageRows: number
  sizes: Record<string, string>
  hidden: string[]
  layout: Record<string, WallLayoutEntry>
  folders: WallFolder[]
  regions: WallRegion[]
  groups: Record<string, string>
  pages: string[]
  order: string[]
}

export type WallResult = {
  ok: true
  version: string
  config: WallConfig
  warnings: string[]
  paths: { yaml: string; layout: string }
}

export type CardEntry = {
  id: string
  title: string
  href: string
  href_lan?: string
  href_wan?: string
  description: string
  icon: string
  abbr: string
  enabled: boolean
  group: string
  ping: string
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

export type CardProbeResult = {
  ok: true
  id: string
  card: CardEntry
  result: { ok?: boolean; status?: string; summary?: string; detail?: { text: string }[] }
}

export type RssFeed = {
  id: string
  title: string
  url: string
  enabled: boolean
  limit: number
  items: number
  site: string
  fetched_at: string | null
  error: { message: string; hint: string } | null
}

export type RssItem = {
  title: string
  href: string
  published_at: string | null
  published_text: string
}

export type RssList = {
  ok: true
  feeds: RssFeed[]
  total: number
  refresh: number
  config_path: string
  live: boolean
}

export type RssItems = {
  ok: true
  feed: string
  title: string
  site: string
  fetched_at: string | null
  items: RssItem[]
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

export type CapsuleMeta = {
  title?: string
  icon?: string
  description?: string
  order?: number
}

export type VaultCapsule = {
  scope?: string
  subdomains?: boolean
  relpath: string
  name: string
  path: string
  url_path: string
  url: string
  bytes: number
  mtime: number
  title: string
  icon: string
  description: string
  source?: string
  enabled?: boolean
  disabled?: boolean
  order?: number | null
  meta?: CapsuleMeta
  has_data?: boolean
  has_backup?: boolean
  storage?: 'data' | 'self-contained'
  upgradeable?: boolean
  repo?: string
  asset?: string
  version?: string
}

export type CapsuleMarketEntry = {
  id: string
  name: string
  name_zh?: string
  author?: string
  description?: string
  description_zh?: string
  repo: string
  asset?: string
  ref?: string
  installed?: boolean
  installed_relpath?: string
  installed_version?: string
  storage?: 'data' | 'self-contained'
  upgradeable?: boolean
}

export type CapsuleUpdateStatus = {
  relpath: string
  repo: string
  current_version: string
  latest_version: string
  method: string
  has_update: boolean
  error?: string
}

export type VaultCapsules = {
  capsules: VaultCapsule[]
  capsules_dir: string
  configured: boolean
  problem: 'disabled' | 'missing' | 'not_dir' | 'unwritable' | null
  problem_detail: string
  configured_path: string
  capsules_enabled?: boolean
  capsules_dir_exists?: boolean
  using_default?: boolean
  default_capsules_dir?: string
  recommended_dir: string
  max_capsules: number
  max_bytes: number
  stale_metadata?: number
  connect_hosts?: string[]
}

export type PluginConfigField = {
  key: string
  label: string
  type?: string
  value?: unknown
}

export type PluginConfigTool = {
  id: string
  name: string
  icon: string
  app_icon?: string
  description?: string
  version?: string
  enabled?: boolean
  running?: boolean
  transport?: string
  panel_url?: string
  has_panel?: boolean
  runtime?: string
  can_inprocess?: boolean
  inprocess_only?: boolean
  installed_external?: boolean
  config: PluginConfigField[]
  tiles?: string[]
}

export type SettingsResponse = {
  ok: true
  path: string
  locale: string
  etag: string
  config: {
    version: number
    locale: string
    app_name?: string
    launcher: {
      hotkey: string
      idle_destroy_seconds: number
      show_on_start: boolean
      favorite_tools?: string[]
      recent_tools?: string[]
    }
    wall: {
      theme: 'dark' | 'light'
      skin: 'ihub' | 'moss' | 'cyber' | 'sublucis' | 'vermilion'
    }
    plugins: {
      panel_isolation: 'subdomain' | 'off'
      default_idle_seconds: number
    }
  }
  settings: Record<string, unknown>
}

export class ApiError extends Error {
  hint: string
  kind: 'network' | 'timeout' | 'http'
  status?: number
  state?: string

  constructor(
    message: string,
    hint = '',
    kind: 'network' | 'timeout' | 'http' = 'http',
    status?: number,
    state?: string,
  ) {
    super(message)
    this.name = 'ApiError'
    this.hint = hint
    this.kind = kind
    this.status = status
    this.state = state
  }
}

const MGMT_TOKEN_STORAGE_KEY = 'ihub.management_token'
let cachedMgmtToken: string | null = null
let mgmtTokenFetch: Promise<string | null> | null = null

function readStoredToken(): string | null {
  if (cachedMgmtToken) return cachedMgmtToken
  try {
    cachedMgmtToken =
      window.sessionStorage.getItem(MGMT_TOKEN_STORAGE_KEY) ||
      window.localStorage.getItem(MGMT_TOKEN_STORAGE_KEY)
  } catch {
    /* storage unavailable */
  }
  return cachedMgmtToken
}

function storeToken(tok: string | null, persist = false) {
  cachedMgmtToken = tok
  try {
    if (tok) {
      window.sessionStorage.setItem(MGMT_TOKEN_STORAGE_KEY, tok)
      if (persist) window.localStorage.setItem(MGMT_TOKEN_STORAGE_KEY, tok)
    } else {
      window.sessionStorage.removeItem(MGMT_TOKEN_STORAGE_KEY)
      window.localStorage.removeItem(MGMT_TOKEN_STORAGE_KEY)
    }
  } catch {
    /* ignore */
  }
}

export function setManagementToken(token: string | null, persist = true) {
  storeToken(token && token.trim() ? token.trim() : null, persist)
}

async function bootstrapManagementToken(): Promise<string | null> {
  if (!mgmtTokenFetch) {
    mgmtTokenFetch = (async () => {
      try {
        const res = await fetch(apiUrl('/api/auth/bootstrap'), { cache: 'no-store' })
        if (!res.ok) return null
        const data = (await res.json()) as { token?: string }
        if (data.token) {
          storeToken(data.token)
          return data.token
        }
        return null
      } catch {
        return null
      } finally {
        window.setTimeout(() => {
          mgmtTokenFetch = null
        }, 0)
      }
    })()
  }
  return mgmtTokenFetch
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  opts: { timeoutMs?: number; keepalive?: boolean } = {},
  retryAuth = true,
): Promise<T> {
  const fullPath = apiUrl(path)
  const timeoutMs = opts.timeoutMs ?? 15_000
  const method = (init.method ?? 'GET').toUpperCase()
  let mgmtToken: string | null = null
  if (method !== 'GET' && method !== 'HEAD') {
    mgmtToken = readStoredToken() ?? (await bootstrapManagementToken())
  }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(fullPath, {
      ...init,
      keepalive: opts.keepalive,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(mgmtToken ? { 'X-IHub-Management-Token': mgmtToken } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    })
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
    if (res.status === 401 && body?.code === 'management_auth_required') {
      storeToken(null)
      if (retryAuth) {
        const fresh = await bootstrapManagementToken()
        if (fresh) return request<T>(path, init, opts, false)
      }
      throw new ApiError(body.error ?? 'management_auth_required', '', 'http', 401, 'management_auth_required')
    }
    if (!res.ok || body?.ok === false) {
      throw new ApiError(
        body?.error ?? t('api.requestFailed', { status: res.status }),
        body?.hint ?? '',
        'http',
        res.status,
        typeof body?.state === 'string' ? body.state : typeof body?.code === 'string' ? body.code : undefined,
      )
    }
    return body as T
  } catch (err) {
    if (err instanceof ApiError) throw err
    if ((err as Error)?.name === 'AbortError') {
      throw new ApiError(
        t('api.timeout.title', { seconds: Math.round(timeoutMs / 1000), path: fullPath }),
        t('api.timeout.hint'),
        'timeout',
      )
    }
    throw new ApiError(
      t('api.network.title', { path: fullPath }),
      t('api.network.hint.browser'),
      'network',
    )
  } finally {
    window.clearTimeout(timer)
  }
}

export const api = {
  tools: () => request<{ ok: true; tools: Tool[] }>('/api/tools'),
  health: () =>
    request<{
      ok: true
      version: string
      mode: string
      locale: string
      plugins_total: number
      plugins_running: number
    }>('/api/health', {}, { timeoutMs: 5_000 }),
  commands: () => request<{ ok: boolean; commands: LauncherCommandEntry[] }>('/api/commands'),
  launcherUsage: () =>
    request<{ ok: true } & LauncherUsageState>('/api/launcher/usage', {}, { timeoutMs: 5_000 }),
  recordLauncherHit: (key: string) =>
    request<{ ok: true } & LauncherUsageState>(
      '/api/launcher/usage/hit',
      { method: 'POST', body: JSON.stringify({ key }) },
      { timeoutMs: 5_000 },
    ),
  openExternalUrl: (url: string, opts?: { reuse?: boolean; reuseWorkbench?: boolean }) =>
    request<{ ok: boolean; target?: string; reused?: boolean }>('/api/window/open', {
      method: 'POST',
      body: JSON.stringify({ url, reuse: opts?.reuse ?? false, reuseWorkbench: opts?.reuseWorkbench ?? false }),
    }),
  popoutWindow: (
    url: string,
    title?: string,
    opts?: {
      width?: number
      height?: number
      min_width?: number
      min_height?: number
      always_on_top?: boolean
      frameless?: boolean
      state_key?: string
    },
  ) =>
    request<{ ok: boolean; mode: 'desktop' | 'browser'; url: string }>('/api/window/popout', {
      method: 'POST',
      body: JSON.stringify({ url, title: title ?? '', ...(opts ?? {}) }),
    }),
  runCommand: (payload: { command: string; sub?: string; argv: string[] }) =>
    request<{ ok: boolean; result: CommandRunResult }>(
      '/api/commands/run',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 180_000 },
    ),
  dashboardCells: (refresh = false) =>
    request<CellListResult>(
      `/api/dashboard/cells${refresh ? '?refresh=true' : ''}`,
      {},
      { timeoutMs: 30_000 },
    ),
  dashboardCell: (cellId: string) =>
    request<{ ok: true; generated_at: string; cell: Cell }>(
      `/api/dashboard/cells/${encodeURIComponent(cellId)}`,
    ),
  dashboardHistory: (points = 48) =>
    request<HistoryResult>(`/api/dashboard/history?points=${points}`),
  dashboardWall: () => request<WallResult>('/api/dashboard/wall', {}, { timeoutMs: 20_000 }),
  dashboardWallSave: (
    payload: { config: Omit<WallConfig, 'order' | 'pages'>; base_version?: string },
    options: { keepalive?: boolean } = {},
  ) =>
    request<WallResult>(
      '/api/dashboard/wall',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000, keepalive: options.keepalive },
    ),
  servicesList: () => request<CardListResult>('/api/services', {}, { timeoutMs: 20_000 }),
  servicesSave: (payload: Record<string, unknown>) =>
    request<{ ok: true; id: string; title: string; group: string; replaced: boolean; path: string }>(
      '/api/services',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000 },
    ),
  servicesRemove: (id: string) =>
    request<{ ok: true; id: string; removed: boolean }>(
      `/api/services/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      { timeoutMs: 20_000 },
    ),
  servicesProbe: (id: string) =>
    request<CardProbeResult>(
      `/api/services/${encodeURIComponent(id)}/probe`,
      {},
      { timeoutMs: 40_000 },
    ),
  linksList: () => request<CardListResult>('/api/links', {}, { timeoutMs: 20_000 }),
  linksSave: (payload: Record<string, unknown>) =>
    request<{ ok: true; id: string; title: string; group: string; replaced: boolean; path: string }>(
      '/api/links',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 20_000 },
    ),
  linksRemove: (id: string) =>
    request<{ ok: true; id: string; removed: boolean }>(
      `/api/links/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      { timeoutMs: 20_000 },
    ),
  rssList: (live = true) =>
    request<RssList>(`/api/rss?live=${live ? 'true' : 'false'}`, {}, { timeoutMs: 30_000 }),
  rssAdd: (payload: {
    url: string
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
    request<{ ok: true; removed: boolean }>(
      `/api/rss/feeds/${encodeURIComponent(feedId)}`,
      { method: 'DELETE' },
      { timeoutMs: 30_000 },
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
    }>('/api/vitals', {}, { timeoutMs: 20_000 }),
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

export const capsules = {
  list: async (): Promise<VaultCapsules> => {
    const raw = await request<{
      ok: true
      enabled: boolean
      user_dir: string
      default_dir: string
      using_default?: boolean
      configured?: boolean
      problem?: VaultCapsules['problem']
      problem_detail?: string
      capsules_dir_exists?: boolean
      stale_metadata?: number
      max_capsules?: number
      max_bytes?: number
      connect_hosts?: string[]
      capsules: Array<{
        name: string
        path: string
        url: string
        size_bytes: number
        has_data?: boolean
        has_backup?: boolean
        storage?: 'data' | 'self-contained'
        upgradeable?: boolean
        repo?: string
        asset?: string
        version?: string
        title?: string
        icon?: string
        description?: string
        order?: number | null
        enabled?: boolean
        meta?: CapsuleMeta
      }>
    }>(`/api/capsules?locale=${encodeURIComponent(getLang())}`)
    const mapped: VaultCapsule[] = (raw.capsules ?? []).map((c) => ({
      scope: c.path,
      relpath: c.path,
      name: c.name,
      path: c.path,
      url_path: c.url,
      url: c.url,
      bytes: c.size_bytes,
      mtime: 0,
      title: c.title || c.name,
      icon: c.icon || '',
      description: c.description || '',
      order: c.order ?? null,
      meta: c.meta,
      has_data: c.has_data,
      has_backup: c.has_backup,
      storage: c.storage ?? 'data',
      upgradeable: c.upgradeable ?? c.storage !== 'self-contained',
      repo: c.repo,
      asset: c.asset,
      version: c.version,
      enabled: c.enabled !== false,
    }))
    return {
      capsules: mapped,
      capsules_dir: raw.user_dir ?? '',
      configured: raw.configured ?? true,
      problem: raw.problem ?? null,
      problem_detail: raw.problem_detail ?? '',
      configured_path: raw.user_dir ?? '',
      capsules_enabled: raw.enabled ?? true,
      capsules_dir_exists: raw.capsules_dir_exists ?? true,
      using_default: raw.using_default ?? raw.user_dir === raw.default_dir,
      default_capsules_dir: raw.default_dir ?? '',
      recommended_dir: raw.default_dir ?? '',
      max_capsules: raw.max_capsules ?? 200,
      max_bytes: raw.max_bytes ?? 32 * 1024 * 1024,
      stale_metadata: raw.stale_metadata ?? 0,
      connect_hosts: raw.connect_hosts ?? [],
    }
  },
  importCapsule: (body: {
    filename?: string
    content?: string
    content_base64?: string
    path?: string
    source_url?: string
    replace?: boolean
    meta?: CapsuleMeta
  }) =>
    request<{ ok: true; relpath: string; replaced?: boolean; unchanged?: boolean; bytes: number }>(
      '/api/capsules/import',
      { method: 'POST', body: JSON.stringify(body) },
      { timeoutMs: 30_000 },
    ),
  upgradeCapsule: (body: {
    relpath: string
    content?: string
    content_base64?: string
    path?: string
    source_url?: string
  }) =>
    request<{ ok: true; relpath: string; bytes: number; etag: string }>(
      '/api/capsules/upgrade',
      { method: 'POST', body: JSON.stringify(body) },
      { timeoutMs: 30_000 },
    ),
  market: () =>
    request<{ ok: true; capsules: CapsuleMarketEntry[] }>('/api/capsules/market', {}, { timeoutMs: 20_000 }),
  installFromMarket: (body: { id?: string; repo?: string; asset?: string; ref?: string }) =>
    request<{ ok: true; result: { relpath: string; version: string; method: string; upgraded: boolean } }>(
      '/api/capsules/install',
      { method: 'POST', body: JSON.stringify(body) },
      { timeoutMs: 60_000 },
    ),
  checkUpdates: (relpath?: string) =>
    request<{ ok: true; updates: Record<string, CapsuleUpdateStatus> }>(
      '/api/capsules/check-updates',
      { method: 'POST', body: JSON.stringify(relpath ? { relpath } : {}) },
      { timeoutMs: 30_000 },
    ),
  setMeta: (body: { relpath: string; title?: string | null; icon?: string | null; description?: string | null; order?: number | null; reset?: boolean }) =>
    request<{ ok: true }>('/api/capsules/meta', { method: 'POST', body: JSON.stringify(body) }),
  toggle: (body: { relpath: string; enabled: boolean }) =>
    request<{ ok: true; enabled: boolean }>('/api/capsules/toggle', { method: 'POST', body: JSON.stringify(body) }),
  remove: (body: { relpath: string; remove_data?: boolean }) =>
    request<{ ok: true; kept_data?: boolean }>('/api/capsules/delete', { method: 'POST', body: JSON.stringify(body) }),
  restoreBackup: (relpath: string) =>
    request<{ ok: true; etag: string }>('/api/capsules/restore', { method: 'POST', body: JSON.stringify({ relpath }) }),
  ensure: (path?: string) =>
    request<{ ok: true; capsules_dir: string; restart_required?: boolean }>(
      '/api/capsules/ensure',
      { method: 'POST', body: JSON.stringify({ path: path || '' }) },
    ),
  openFolder: () =>
    request<{ ok: true; path: string }>('/api/capsules/open-folder', { method: 'POST', body: '{}' }),
}

let settingsGetInFlight: Promise<SettingsResponse> | null = null

export const settings = {
  get: () => {
    // Coalesce concurrent mount-time GETs (i18n, app name, sidebar, registry) into one request.
    if (!settingsGetInFlight) {
      settingsGetInFlight = request<SettingsResponse>('/api/settings').finally(() => {
        settingsGetInFlight = null
      })
    }
    return settingsGetInFlight
  },
  set: (key: string, value: unknown) =>
    request<SettingsResponse>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ key, value }),
    }),
  patch: (keys: Record<string, unknown>) =>
    request<SettingsResponse>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ keys }),
    }),
}

export type ClipboardKind = 'text' | 'url' | 'color' | 'code' | 'image'

export type ClipboardItem = {
  id: number
  hash: string
  kind: ClipboardKind
  content: string
  preview: string
  image_file?: string
  image_url?: string
  image_w?: number
  image_h?: number
  byte_size: number
  source_app?: string
  copy_count: number
  pinned: boolean
  created_at: number
  updated_at: number
}

export type ClipboardStatus = {
  supported: boolean
  watching: boolean
  ax_trusted: boolean
  total_items: number
  pinned_items: number
}

export type ClipboardListResponse = {
  ok: true
  total: number
  pinned: number
  count: number
  items: ClipboardItem[]
  status: ClipboardStatus
}

export type ClipboardPasteResult = {
  ok: boolean
  pasted: boolean
  code: 'pasted' | 'copied_need_ax' | 'copied' | 'failed'
  item: ClipboardItem
}

export function requestQuickPaste(
  text: string,
  autoPaste: boolean,
): Promise<{ ok: boolean; pasted: boolean; code: string }> {
  return request('/api/clipboard/write-and-paste', {
    method: 'POST',
    body: JSON.stringify({ text, auto_paste: autoPaste }),
  })
}

export const clipboardApi = {
  list: (params: { q?: string; kind?: string; pinned?: boolean; limit?: number } = {}) => {
    const sp = new URLSearchParams()
    if (params.q) sp.set('q', params.q)
    if (params.kind && params.kind !== 'all') sp.set('kind', params.kind)
    if (params.pinned) sp.set('pinned', 'true')
    if (params.limit) sp.set('limit', String(params.limit))
    const qs = sp.toString()
    return request<ClipboardListResponse>(`/api/clipboard${qs ? `?${qs}` : ''}`)
  },
  add: (content: string, sourceApp = 'Web') =>
    request<{ ok: true; item: ClipboardItem }>('/api/clipboard', {
      method: 'POST',
      body: JSON.stringify({ content, source_app: sourceApp }),
    }),
  pin: (id: number) =>
    request<{ ok: true; item: ClipboardItem }>(`/api/clipboard/${id}/pin`, {
      method: 'POST',
    }),
  paste: (id: number, autoPaste: boolean) =>
    request<ClipboardPasteResult>(`/api/clipboard/${id}/paste`, {
      method: 'POST',
      body: JSON.stringify({ auto_paste: autoPaste }),
    }),
  remove: (id: number) =>
    request<{ ok: true; deleted: boolean }>(`/api/clipboard/${id}`, {
      method: 'DELETE',
    }),
  clearUnpinned: () =>
    request<{ ok: true; removed: number }>('/api/clipboard', {
      method: 'DELETE',
    }),
  status: () => request<{ ok: true; status: ClipboardStatus }>('/api/clipboard/status'),
  requestAccessibility: () =>
    request<{ ok: true; ax_trusted: boolean; status: ClipboardStatus }>('/api/clipboard/accessibility', {
      method: 'POST',
    }),
}

export type CatalogPlugin = {
  id: string
  name: string
  description: string
  repo: string
  subdir?: string
  ref: string
  version: string
  installed: boolean
  installed_version?: string
  enabled: boolean
  builtin: boolean
}

export const pluginConfigs = {
  list: async (): Promise<{ ok: true; plugins: PluginConfigTool[] }> => {
    const raw = await request<{
      ok: true
      plugins: Array<{
        id: string
        name: string
        version: string
        description: string
        icon?: string
        app_icon?: string
        enabled: boolean
        running: boolean
        transport: string
        has_panel: boolean
        panel_url: string
        runtime?: string
        can_inprocess?: boolean
        inprocess_only?: boolean
        installed_external?: boolean
      }>
    }>('/api/plugins')
    return {
      ok: true,
      plugins: (raw.plugins ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        icon: p.icon || 'plugin',
        app_icon: p.app_icon,
        description: p.description,
        version: p.version,
        enabled: p.enabled,
        running: p.running,
        transport: p.transport,
        has_panel: p.has_panel,
        panel_url: p.panel_url,
        runtime: p.runtime,
        can_inprocess: p.can_inprocess,
        inprocess_only: p.inprocess_only,
        installed_external: p.installed_external,
        config: [],
      })),
    }
  },
  install: (payload: {
    source: string
    subdir?: string
    force?: boolean
    confirmed: true
    mode?: 'auto' | 'release' | 'git'
    ref?: string
  }) =>
    request<{
      ok: true
      plugin: { id: string; name: string; version: string }
      message: string
      install_method?: string
      asset?: string
      checksum_verified?: boolean
    }>(
      '/api/plugins/install',
      { method: 'POST', body: JSON.stringify(payload) },
      { timeoutMs: 120_000 },
    ),
  remove: (id: string, confirmed: true) =>
    request<{ ok: true; id: string; message: string }>('/api/plugins/remove', {
      method: 'POST',
      body: JSON.stringify({ id, confirmed }),
    }),
  catalog: () => request<{ ok: true; plugins: CatalogPlugin[] }>('/api/plugins/catalog'),
  setEnabled: (id: string, enabled: boolean) =>
    request<{ ok: true; id: string; enabled: boolean; message: string }>(
      `/api/plugins/${encodeURIComponent(id)}/enable`,
      { method: 'POST', body: JSON.stringify({ enabled }) },
    ),
}
