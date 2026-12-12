# ihub frontend (GUI) development

`web/` is a Vite + React 19 + TS app: `web/dist` is served by the backend and embedded in the Tauri
shell at build time. **The code is authoritative** — this page is the map, not the contract. Module
map/data flow: `docs/architecture.md`; tool inventory: `README.md`.

## Structure

```text
web/
├── vite.config.ts            react + tailwind v4; dev 5173 proxies /api → 127.0.0.1:8790
└── src/
    ├── main.tsx App.tsx      StrictMode → I18nProvider → ErrorBoundary → App (owns URL/view/prefs)
    ├── api.ts tauriBridge.ts /api/* via request(); ApiError{message,hint,kind}; shell IPC behind isTauri()
    ├── panelPrefs.ts wallLayout.ts wall prefs decoder/cache (the truth is ~/.ihub/wall.yaml);
    │                         pure bento math (paging, clamping, tiers)
    ├── design.css            design tokens + .ui-* blocks; bento.css aliases them for the grid and
    │                         card shell; theme-light.css overrides tokens + dark-utility bridges;
    │                         theme-skins.css = the palettes (one block per skin × dark/light)
    ├── i18n/                 index.tsx (provider, t) + catalogs/*.ts
    └── components/
        ├── icons/            Icon.tsx (IconName union), ToolIcon.tsx, status.tsx
        ├── cardRegistry.ts Card.tsx  panel inventory + statusTone(); the only card shell
        ├── Launcher.tsx Dashboard.tsx PanelCustomize.tsx ComponentLibrary.tsx
        └── settings/ (registry.tsx, *Section.tsx) and <Tool>.tsx panels
```

## Views and routing

Three views — `launcher`, `workbench`, `settings`; with no deep link the desktop shell lands on the
launcher and a browser on `dashboard`.

| Route | Enters |
| --- | --- |
| `/` | launcher (desktop) / workbench with `dashboard` (browser) |
| `/apps/<id>` (+ `?q=`) | workbench on that tool |
| `/settings?section=<id>` (+ `?view=settings`) | settings, at that section |
| `?view=wall` | full-page wall: workbench with the sidebar collapsed ("open in browser") |

- `App.tsx` is the only writer of the URL (`pushState`); `?tool=` is accepted alongside `/apps/<id>`,
  and deep links open in a new tab instead of navigating the host webview.
- Keys: `Cmd/Ctrl+P` pin, `Cmd/Ctrl+,` settings, `Cmd/Ctrl+K` launcher, `Cmd/Ctrl+\` collapse sidebar;
  `ESC` order: leave edit mode → close customize popover → leave settings → workbench → hide. Inside
  the launcher `ESC` closes the command result panel → clears the query → hides. The
  tray's "Settings" arrives as the `ihub:open-settings` event carrying a section id.

Menu labels are translated once when the tray is built. Because `ui_language` is a **backend-owned** key
(the settings page persists it through `/api/settings`, and `set_setting` refuses non-shell keys), the
shell never sees the change by itself: the language selector calls the `refresh_shell_language` command,
which re-reads `settings.json` and rebuilds the tray menu in the new language (no restart). The same
resolver, `i18n::lang`, is a total mapping — `en*` → En, `zh*` → ZhCn — so every value the backend accepts
is handled.
- Sidebar = `/api/tools` order (adapter scan order, never re-sort); `dashboard` renders as the fixed
  "Desktop" entry. Ids in `PANEL_TOOLS` render a panel, anything else says "no panel yet". The
  outermost `ErrorBoundary` keeps a render crash visible (text + reload), never a blank page.

## Adding a tool panel

1. `ihub/server/adapters/<id>.py`: `TOOL_META` plus routes/MCP/CLI (contract: `docs/plugins.md`).
2. `api.ts`: types + call function (always through `request()`).
3. `components/<Id>.tsx`, one render line inside the `tool-page` section of `App.tsx`, the id in
   `PANEL_TOOLS`, title/icon keys in `cardRegistry.ts`; add 2–3 assertions to `smoke.mjs`.
   Import it with `lazy(() => import('./components/<Id>'))` and put the line under the shared
   `<Suspense>` in `App.tsx` — a tool page is one page in the sidebar, so its code belongs to that page
   change, not to the first paint (`Scheduler` / `Rss` / `Vitals` are the existing examples).

Panels only call `api` / `tauriBridge` — no `fetch`, shell commands, `fs`, or hand-built
`127.0.0.1:8790` URLs. Icons are `IconName`s (backend `TOOL_META.icon` too); `ToolIcon` also accepts a single emoji
glyph as a fallback, but new tools should use icon names. A settings section is `settings/<Xxx>Section.tsx` + one entry in
`settings/registry.tsx`; options come from `schema` and writes go through `setKey` / `resetKey`
(never `invoke` directly, never fake a save in browser mode). Sections are `lazy()` chunks — the
settings screens are not in the first paint — so a section test must wait for the section **body**
(the shell paints the page header before the chunk arrives), and the whole settings view is a `lazy()`
chunk too (`App.tsx`); both Suspense fallbacks live with the shell that owns them.

## Bento grid (dashboard only)

The wall lives only in `components/Dashboard.tsx`, the workbench is one tool per page and tools have no
size. One paged `react-grid-layout` grid per block holds cells, icons and folders; `kind` decides their
behavior:

- **Cells** — information cards with body text, resizable and content-adaptive.
- **Icons / folders** — app and capsule launchers; freely draggable to any grid slot/page, but locked
  to exactly 1×1 (no size menu or resize handle). New plugins land after existing icons in the
  default shelf packing.

| Item | Value |
| --- | --- |
| Columns | ≥1024px → 12, 640–1023 → 6, <640 → 3 (`wallLayout.ts`, by viewport) |
| Row height / gap | fixed 80px / 12px (`ROW_PX`, `GRID_GAP` = `--bento-gap`); 8px radius |
| Rows per page | `clamp(4..12, (availableH + gap) / (ROW_PX + gap))` |
| Size tiers | cells: `md` 6×2 · `lg` 6×4 · `full` 12×2 (minimum 3×2); icons/folders: fixed `sm` 1×1 |

- Coordinates are stored at the 12-column base and clamped to 6/3 columns when rendering. Default
  placement: icons and folders first, then `zone: todo`, then `zone: status` by `order`;
  `prefs.layout` entries win. `zone`/`order` no longer render section headers.
  `prefs.dock` was retired together with the old icon strip; icon order is now purely grid placement.
- Paging: `packPages` shelf packing skips the full shelf height; dots appear for >1 page and get a red
  dot when that page holds an alert; swipe ≥60px or drag to the page edge.
- Adaptive height: unsized cells measure content (`Range`) and only grow down, capped at
  `rowsPerPage - y`; a cell with `prefs.sizes[id]` stops adapting — and since `prefs.layout` wins at
  render time, a size change must write both. Fixed 1×1 items are normalized on read and write, so
  stale size/layout values cannot enlarge them.
- Folders hold icons only (`folder:<id>`), members keep their layout entries; dragging an icon onto
  another icon/folder and hovering 600ms merges them into a folder tile. **Edit mode** (drag, remove,
  add, resize, pack) and the **customize popover** (theme, packing, reset) are deliberately separate:
  operations live on the wall, global settings in the popover.
- One `GET /api/dashboard/cells` feeds everything; the next interval comes from `next_refresh_in`
  (15–300s, paused while hidden). The first frame never guesses: `prefs.layout` is in localStorage,
  so every card the files already place is drawn as a skeleton **at its own box inside its own block**
  (`data-preview="1"`, `previewCellsOf`) — blocks keep their cards, folded groups stay bars, and
  nothing moves when the data lands. Only a wall with nothing to preview (first run, cleared wall)
  draws five placeholder cards under `[data-testid="wall-skeleton"]`.

## Design system and theme

- Colors, radii, spacing and shadows exist only in `:root` of `design.css`; `bento.css` aliases them.
  The light theme overrides tokens only, plus bridges for dark-only Tailwind utilities — prefer
  `.ui-*` and variables so both themes stay correct. A brand change touches `design.css`,
  `theme-light.css`, `gen_app_icons.py` and `web/verify-favicon-scheme.mjs`.
- Dark by default: `prefs.theme` lands on `<html data-theme>` in a `useLayoutEffect` (no flash).
- **Two orthogonal axes**: `data-theme` (`dark`/`light`) is the brightness direction, `data-skin` is
  the palette (`ihub` moss · `cyber` · `sublucis` · `vermilion`, every one of them with a
  day and a night variant). A skin is a token block in `theme-skins.css` plus one id in
  `panelPrefs.ts`'s `SKINS` — nothing else. A light-accent palette (crayon orange, safelight amber)
  overrides `--ink-accent-on` instead of shipping white text on a bright fill.
  Keep it plain: radius ≤8px, no gradients or glows, one primary button per screen, status never by
  color alone. Prefs live in **files** (`~/.ihub/wall.yaml` + `wall.layout.json`, see
  the "Wall" section of [config.md](config.md)): App.tsx owns the state, mirrors
  it there (debounced) and adopts the file when it changes on disk; `localStorage` is only the
  first-paint cache. "Restore defaults" = `DEFAULT_PREFS`, written back through the same path.

## First paint (首屏预算)

What the app downloads before it is usable is **`index-*.js` + `i18n-*.js` + one CSS file** — nothing
else. Everything a view does not need at startup is a `lazy()` chunk with its own `<Suspense>` fallback:

| Chunk | Loaded |
| --- | --- |
| `components/Scheduler.tsx` / `Rss.tsx` / `Vitals.tsx` | opening that tool page in the sidebar |
| `components/Settings.tsx` + `settings/*Section.tsx` | opening settings, one section chunk per click |
| `catalogs/settings.ts` + `catalogs/settings-panels.ts` | with the settings view, awaited **before** it mounts |

`Services` / `Links` stay in the entry on purpose: they are one-line wrappers around `CardsPanel`, and
splitting both would just create a shared chunk that the first page change fetches anyway.

Adding a panel or a section costs the first paint nothing as long as it goes through the same two
steps (a `lazy()` import and, if it owns copy, an `ON_DEMAND_CATALOGS` entry in `i18n/index.tsx`).
When you change this budget, measure it instead of guessing — `npm run build` prints every chunk's
raw/gzip size, and the network view is checkable by loading `/` with the DevTools JS filter (a
dynamic import that sneaks into the entry shows up there immediately, and `smoke.mjs` catches the
regression that matters: a view that renders before its chunk arrives).

Measured 2026-12 on this tree (gzip): first paint **146 kB JS** (`index` 127 + `i18n` 19) + 16 kB CSS,
down from a single **182 kB** JS file before the split (−20% JS, −18% with CSS): tool pages −8 kB, the
settings screens −18 kB, the settings copy −19 kB.

Replacing `react-grid-layout` with a hand-written binding (a `WallGrid` + the ~80 lines of arithmetic it
needs) was tried and **reverted**: it saved 16 kB of first paint and removed 11 packages, but the grid is
the wall's most user-visible surface — dragging, resizing, the merge gesture, edit-mode clicks — and the
replacement needed several rounds of fixes to keep parity. Not worth it for 16 kB; the dependency earns
its place. Keep the lesson, not the change: the achievable reduction was measured, the panels/settings
splits above were the parts that paid off without touching user-visible behaviour.

What it cost to get there is worth knowing before chasing the next kilobyte: the moved code is only
worth its own weight. A 20 kB slice of catalog text came back as 18 kB of first-paint saving (splitting
a chunk loses cross-chunk compression), while the three tool panels — 27 kB raw, 7.6 kB gzip — bought
just 3.6 kB, because the bulk of their size is framework and shell code that `index` keeps anyway. That
is the ceiling signal: **the remaining first paint is the wall itself**, not the pages hanging off it.

## Verification

```bash
uv run ihub gui --no-open &      # serves web/dist — build first
cd web && npm run build && npm run smoke   # tsc --noEmit + vite build, headless Chrome e2e (<main> only)
cd web && node verify-bento-grid.mjs && node verify-bento-qa.mjs && node verify-contrast.mjs
#   ↑ 对比度探针把 5 套配色 × 日间/夜间 都量一遍（墙 + 设置页）
cd web && node verify-edit-mode.mjs && node verify-settings-ui.mjs && node verify-rss.mjs
cd web && node verify-cli.mjs              # MCP tools/list + CLI --json ≡ HTTP body
cd web && node verify-api-origin.mjs       # no relative /api calls (static; no backend needed)
```

- Env: `IHUB_GUI_URL` (default `http://127.0.0.1:8790/`), `IHUB_CHROME` (local Chrome), `OUT_DIR`
  (bento scripts: screenshots).
- The wall's layout is **file-backed** now, so a fresh browser profile no longer means a fresh wall:
  the scripts that drive it (`smoke`, `verify-bento-*`, `verify-contrast`, `verify-edit-mode`) snapshot
  `~/.ihub/wall.yaml` + `wall.layout.json` through `web/wall-state.mjs`, reset them to the baseline, and
  put the original files back at the end. A new wall-driving script must do the same, otherwise it
  inherits the previous run's icon folders and sizes (and leaves its own behind).
- `verify-contrast.mjs` prints a report and sets no exit code: the target is 0 failing spots in all
  10 states (dark/light × wall / tool page / settings / launcher, plus the customize popover) at a
  threshold of 4.5 (3.0 for large text).
- Layout checks assert no page or card-body horizontal overflow, nothing outside the viewport, no real
  clipping, 8px radius, sidebar 256/56px, no console errors. `verify-settings-ui.mjs` stubs
  `__TAURI_INTERNALS__` and asserts IPC command names/argument shapes — extend it with every new
  section or write path. Smoke selects semantic `data-*` hooks, not layout classes.

## Pitfalls

- A fresh worktree has no `web/node_modules` (symlink the main repo's, remove later) and no `web/dist`,
  which `pyproject.toml` force-includes: build before `uv run`, and rebuild before the shell can see a
  frontend change (`web/dist` is embedded at compile time).
- Backend addresses come from `getBaseUrl()` / `apiUrl()` in `src/backendUrl.ts` — in practice: go
  through `api.ts`'s `request()`, never `fetch('/api/…')`. The desktop window loads the bundled frontend,
  so its origin is `tauri://localhost` while the API is on `127.0.0.1:8790`; and the shell's asset
  protocol answers an unknown path with `index.html` and **status 200**, so a relative API call fails as
  a baffling "HTTP 200" (that is how the settings page's plugin uninstall broke). Same-origin relative
  paths are correct only when the backend serves the page (`ihub gui`, any port). `verify-api-origin.mjs`
  guards this statically.
- `IHUB_GUI_URL` only changes where the scripts point, not where the UI points: acceptance runs on
  8790, or with `--port 5173` (Vite) + `IHUB_GUI_URL`. macOS ships no `timeout`: bound scripts with
  playwright/node timeouts.
- `~/.ihub/.env` holds secrets (never print); the server is `127.0.0.1`-only, no auth.
