# Config: `~/.ihub/settings.json`

## File and config root

**One data root: `~/.ihub`** (hidden, app-owned). Settings, state files (`rss.json`, `schedule.json` + `schedule/`,
`httpjson.json`, `dashboard/`, `wall.yaml` + `wall.layout.json`, `plugins/`, `plugins.lock.json`, `plugins-registry-cache.json`,
`capsules.json`), `logs/`, `.env` and the default capsule library (`~/.ihub/capsules`) all live
under it, so "back up / carry to another machine" is one folder. The only writes outside it are `capsules_dir` (when
explicitly overridden) and the OS-owned locations ihub does not own: the scheduler daemon's `~/Library/LaunchAgents/*.plist` (systemd user units on Linux).

`IHUB_SETTINGS_FILE` names the file (its parent is then the config root) → `IHUB_CONFIG_DIR` → `~/.ihub`,
identically on both sides. A missing file reads as defaults and is not created until the first write; writes are atomic
(temp + rename), nothing is cached in memory, and secrets live only in `.env` (`IHUB_*`, Python-side, never echoed).

The same root holds the other machine-state files: `rss.json`, `schedule.json` + `schedule/`, `httpjson.json`
(the built-in JSON cards: one card = one wall cell, templates over one JSON endpoint — `${NAME}` reads `.env`), `dashboard/`,
`wall.yaml` + `wall.layout.json` (the wall's look and layout — see the Wall section below),
`plugins/` + `plugins.lock.json` + `plugins-registry-cache.json`, `logs/`, and
`capsules.json` (declared capsule details: name / icon / description / order, keyed by relpath — see
[capsules.md §6b](capsules.md)). User content stays wherever `capsules_dir` points: empty means the default
`~/.ihub/capsules` (created on the first import/save), and `capsules_enabled: false` turns that layer off.

## Serving from another host (reverse proxy / container)

Two environment variables turn the local GUI into a service someone else can reach; both default to the
local-only behaviour, so a desktop install is unchanged:

| Variable | Default | Meaning |
| --- | --- | --- |
| `IHUB_HOST` | `127.0.0.1` | bind address passed to uvicorn (`0.0.0.0` inside a container) |
| `IHUB_ALLOWED_HOSTS` | empty | comma-separated names the server accepts in the `Host` header, e.g. `hub.example.com` (ports are ignored). The middleware otherwise answers `400 server.host_not_allowed` — that gate is DNS-rebinding protection, not a bug, so a proxied deployment has to name itself |

The proxy must forward the original `Host` (Traefik does by default; `proxy_set_header Host $host` for nginx)
and the name must be listed, because the check runs on `request.url.hostname`, not on `X-Forwarded-*`.

Two more things a remote deployment needs: `panel_isolation: "off"` in `settings.json` (plugin panels are
served from `<plugin>.plugins.localhost`, which only resolves on the machine itself), and a network gate in
front of it — the dashboard has write endpoints (`/api/settings`, `/api/plugins/*`, `/api/dashboard/wall`) and
no authentication of its own. Reader-side fetches (`probe`, widgets, RSS) happen **server-side**, so the
container has to reach the LAN hosts in `services.yaml`; `${NAME}` secrets keep working by copying `.env`
into the config root.

## Ownership and entry points

- **Shell owns** `version`, `hotkeys.*`, `tray.*` (needed at startup); Rust's `save` merges only those and preserves
  every other top-level key verbatim. **Backend owns** the rest (`capsules_*`, `ui_language`, `app_name`,
  `plugins_registry_url`, `plugins`); Python writes only known keys and preserves unknown ones.

| Entry point | How |
| --- | --- |
| Desktop settings page | shell keys via Tauri IPC, all others via `GET/PUT /api/settings` |
| Web settings page (`/?view=settings`), scripts | `GET/PUT /api/settings`, `POST /api/settings/reset` |

Reads are **lenient** (a broken item falls back alone and adds one warning); writes are **strict** (any invalid item → `400`, nothing written).

| Method | Path | Semantics |
| --- | --- | --- |
| `GET` | `/api/settings` | `{ok, path, settings, schema, warnings}`; defaults filled in |
| `PUT` | `/api/settings` | `{"key","value"}` or `{"keys":{…}}`; `null` restores that item's default |
| `POST` | `/api/settings/reset` | `{"key"}` restores one item, no `key` restores the document |

`schema` (`keys`, `hotkey_actions`, `tray_fields`, `close_behaviors`, `click_behaviors`, `defaults`) is what the UI reads.

## Key catalog

Section names (`hotkeys`, `tray`, `plugins`) read and write as a whole; action ids and tray fields are enumerated.

| Path | Type | Default | Validation |
| --- | --- | --- | --- |
| `version` | int | `SETTINGS_VERSION` | program-maintained: `set` errors, reads ignore the on-disk value |
| `hotkeys.toggle_panel` | string | `Option+Space` | combo: ≥1 modifier + exactly 1 key (char, named key, `F1–F24`), unique across actions; `""` = unbound |
| `hotkeys.show_panel`, `hotkeys.hide_panel` | string | `""` | as above |
| `tray.close_behavior` | enum | `hide` | `hide` / `quit` |
| `tray.left_click` | enum | `toggle_panel` | `toggle_panel` / `show_menu` / `none` |
| `tray.double_click` | enum | `none` | same three literals |
| `tray.show_on_start` | bool | `false` | boolean |
| `tray.show_notifications` | bool | `false` | boolean |
| `capsules_dir` | string | `""` (the default location) | absolute or `~/…`, trailing `/` stripped; **empty = the default location** `<config root>/capsules`, created on the first import/save (empty is *not* "off") |
| `capsules_enabled` | bool | `true` | the user capsule library's on/off switch; `false` = built-in samples only (`POST /api/capsules/ensure` turns it back on) |
| `capsules_disabled` | list[str] | `[]` | strings; matched as `source:relpath`, `relpath`, top-level directory or bare name |
| `capsules_subdomains` | bool | `false` | boolean; effective per capsule = `overrides[scope] ?? this` |
| `capsules_subdomains_overrides` | object | `{}` | non-empty string keys, boolean values; written whole |
| `panel_isolation` | `"subdomain"` \| `"off"` | `"subdomain"` | plugin panels get their own origin and may only call their own routes; `"off"` = legacy same-origin panel ([`plugin-trust.md`](plugin-trust.md)) |
| `capsules_connect_hosts` | list[str] | `["127.0.0.1:11434"]` | `host:port` entries (a pasted URL is reduced to its host and port); the port is mandatory — a CSP source list cannot express a range, so the LAN is registered one box at a time. Each entry becomes `http://` / `ws://` / `wss://` in every capsule page's `connect-src`; at most 16 |
| `ui_language` | string | `en` | `en` / `zh-CN`; drives UI and error language |
| `sidebar_open_on_start` | bool | `true` | whether the sidebar is open when the app starts; toggling it during a session does not change the setting |
| `app_name` | string | `""` (the built-in name) | what the app calls itself: sidebar mark, page header and browser tab. One line, whitespace-normalized, at most 32 characters; writes longer than that are rejected, a hand-edited longer one is cut with a warning. Empty always means the built-in name (it is the default value, so it is never pinned into the file) |
| `plugins_registry_url` | string | `https://raw.githubusercontent.com/ihub-plugins/ihub-plugins/main/registry.json` | string; backend-only (marketplace index). Empty = the official index (settings files written by earlier builds carry `""` there, so empty must keep meaning "default"); store a URL to use your own index |
| `plugins_marketplace` | bool | `true` | backend-only; `false` = the marketplace is off: nothing is fetched and installing by id stops resolving. The switch, not an empty URL — the old default was persisted as `""` in every existing config |
| `plugins` | object | `{}` | open map: the section and each `plugins.<id>` must be objects |

`capsules_dir` overrides the library location scanned by `capsules.py`; leaving it empty uses
`<config root>/capsules`, which `POST /api/capsules/import` / the first capsule save create on demand
([`capsules.md`](capsules.md)). The default is deliberately **not** pinned into the file: no absolute path is
written, so the library moves with the data root. Turning the layer off is `capsules_enabled: false`, never an
empty path (the same split as `plugins_registry_url` / `plugins_marketplace` — `""` is the default value of
every settings file ever written, so it cannot also mean "disabled").

## `plugins.*`: open namespace

The host enforces shape only — `plugins` is an object and each `plugins.<id>` is an object; a broken section is
skipped with a warning on read. Inner keys are outside the catalog: declared fields (the `config` section of
`plugin.json`, or `TOOL_META["config"]` for core plugins) are type-checked (`str`/`bool`/`int`), undeclared keys
accept any JSON value. `plugins.<id>._enabled = false` disables that plugin (a `disabled` file in its directory wins);
a section written as `null` becomes `{}`, a single key as `null` becomes the manifest default. Declarations come from
`GET /api/plugins`, values from `settings.plugins.<id>.<key>`.

## Changing a key

- **Shell key**: add it to `tauri/src/config.rs` (`Settings`, `defaults()`, `get_path`/`set_path`, `known_keys()`,
  `overlay_keys()`, `unknown_keys()`, tests) **and** to `settings.py` (`defaults`/`known_keys`/`default_value`/
  `read_value`/`apply_value`), then run `./tauri/scripts/verify-settings-parity.sh` and `cd tauri && cargo test config::`.
- **Backend key**: change `settings.py` only; the shell's merge-write preserves it. `SETTINGS_VERSION` is
  program-maintained; this codebase carries no migrations for older shapes.

## Broken files and versions

| Case | Behavior |
| --- | --- |
| Not valid JSON / top level not an object | renamed to `settings.json.corrupt-<stamp>.bak`, this run uses defaults |
| One broken item | that item falls back, `warnings` names it |
| Any other `version` | `version` is program-maintained: it is corrected on the next write, and known fields read normally |

## Verification

```bash
./tauri/scripts/verify-settings-parity.sh        # version / enums / hotkey actions / catalog, both sides
cd tauri && cargo test config::                  # defaults, validation, conflicts, env overrides
make verify-backend                              # /api/settings assertions on an isolated config root
cd web && node verify-settings-ui.mjs            # settings page ↔ IPC + /api/settings, end to end
# tests and scripts always use a temporary config root (IHUB_CONFIG_DIR / IHUB_SETTINGS_FILE)
```

## Wall: `~/.ihub/wall.yaml` + `~/.ihub/wall.layout.json`

The desktop page's look and placement are **files, not API state**: what you drag on screen and what you
type in an editor are the same thing. Implementation:
`ihub/server/adapters/_wall_config.py`; routes: `GET/POST /api/dashboard/wall` (`api-contract.md` §8).

Paging is three keys under `appearance`:

| Key | Default | Meaning |
| --- | --- | --- |
| `pageMode` | `fixed` | `fixed` = a page holds `pageRows` rows and a card that does not fit moves to the next page (phone home screen: pages are explicit, empty ones are fine). `free` = a page has **no height limit** — it grows with its content and the content area scrolls (one scrollbar, not a fixed box scrolling inside itself) |
| `pageRows` | `0` | `0` = as many rows as the window fits; `4`–`12` = a capacity that survives resizing (cards stop jumping pages when the window changes) |
| `pageNav` | `bottom` | `top` / `bottom` — where the page switcher sits. It stays reachable either way (`fixed`: a fixed slot in the page box; `free`: sticky to the edge of the scrolling area) |

Cards never overlap because the layout does not have room: an entry whose coordinates exceed its page
spills to the next page, a card grows only into space that is free below it, and coordinates pointing at
a page the wall does not have are dropped with a warning (the cards are placed again automatically).

| File | Owner | Contents |
| --- | --- | --- |
| `wall.yaml` | **people and agents** | `appearance.theme` (`dark`/`light`), `appearance.skin` (`ihub`/`cyber`/`sublucis`/`vermilion` — the palette, each with a day and a night variant), `appearance.packing` (`compact`/`free`), `pages` (names; the count is the minimum page count), `cells` (what is on the wall, in order, with an optional `size` tier and `group`), `hidden` (installed but not drawn), `regions` (frame **names**) |
| `wall.layout.json` | **the app** | `layout` (per-id `page/x/y/w/h` from a drag or resize), `folders` (icon folders) and `regions` (frame **boxes**) |

```yaml
# ~/.ihub/wall.yaml — the first read creates it, comments included
version: 1
appearance:
  theme: dark
  skin: ihub               # palette: ihub moss · cyber · sublucis · vermilion
  packing: compact
pages:
  - Main
  - Ops
cells:
  - tool:rss            # app icons use tool:<id> / app:<relpath>
  - id: rss.example-com
    size: lg               # sm 1×1 · md 6×2 (default) · lg 6×4 · full 12×2
  - rss.example-com
hidden: [svc.example]      # installed, not drawn
regions:                   # titled frames; the box lives in wall.layout.json
  - id: tools
    name: Tools
cells:
  - id: rss.example-com
    group: tools           # declared membership: this card belongs to that frame
```

Why two files instead of one: they carry **disjoint fields**, so a drag (JSON) and a hand edit (YAML)
can never overwrite each other; coordinates are machine state that nobody wants to read, and writing
them into YAML on every drag would shred its formatting and comments.

Rules:

- **Hot reload.** While the page is visible it polls `GET /api/dashboard/wall` every 3 s and adopts any
  change of `version` (a hash of both files). Editing the file is enough — no restart. While edit mode
  is on, a change is held back and the wall shows a "reload" button instead (applying it mid-drag would
  reflow the grid under your finger).
- **Two-way.** The popover (theme / skin / packing), the size tiles and "remove from the wall" write back into
  `wall.yaml` through `ruamel.yaml` round-trip, so comments and entry order survive. Every other change
  (drag / resize / folder) goes to `wall.layout.json`.
- **Lost writes are recovered.** localStorage (`ihub.panel.prefs`) is only the first-paint cache, plus a
  `ihub.panel.pending` marker: a change the backend never confirmed is pushed again on the next boot
  instead of being silently reverted.
- **A broken file never blanks the wall.** A YAML syntax error, an unknown `size` or a corrupt layout
  file falls back to the defaults and comes back as a `warnings` entry, which the wall renders as a line
  under the header.
- **Stale writer.** `POST` with a `base_version` that no longer matches keeps the YAML half (a hand edit
  wins) and still applies the layout half.
- **Order without dragging.** `cells` order = wall order: listed ids pack first, everything else follows
  in registry order (so a newly installed plugin still shows up). Arrays (`cells`, `hidden`, `pages`,
  `folders`, `regions`) are read leniently: unknown ids, duplicate ids and invalid values are dropped
  with a warning.
- **Regions group cards on a page.** A frame's box **is the cards' area**; its title (name + collapse
  chevron) is drawn in a **band of its own** above the frame. That band is what a group costs: `GROUP_PAD`
  (28px) above the frame and 28px below it, applied as a render-time offset (`regionBand`) — grid rows
  stay 80px and integer, so compaction, spilling and the hand-editable files are untouched. A group
  therefore adds ~56px, not a whole 80px row. Names and membership are hand-editable in `wall.yaml`
  (`regions[].name`, `cells[].group`), boxes are dragged (`wall.layout.json`) — the same split as
  `pages:` names vs coordinates.
- **Folding** (`collapsed: true` on the box in `wall.layout.json`) hides a group's cards and leaves a
  `REGION_FOLD_H` (40px) title bar — shorter than a grid row, with a small gap under it — instead of an
  80px row holding one line of text. The space it frees is closed up **in the renderer** (`collapseShift`),
  so folding never rewrites coordinates and unfolding restores the previous geometry exactly — a real
  re-layout would lose the user's positions on every toggle. Groups must not overlap in the file either:
  a folded bar on top of the next group is a data problem, not a folding one.
- **Membership is declared, not derived.** A drag decides it once, at drop time: landing inside a
  frame's box joins it, landing outside leaves it, and the result is written to `cells[].group`. After
  that, compacting, clamping, resizing the frame or hand-editing coordinates can never move a card in
  or out of a group behind your back. Writing `group:` by hand puts a card into a frame even when it
  has no coordinates yet (it is placed inside the frame). Deleting a frame never deletes its cards —
  it clears their `group`.
- **A member stays in its frame**: it is clamped into the frame's body horizontally and vertically
  (a card taller than the body is top-aligned, never resized), and it is never spilled to the next
  page — the frame keeps its cards. In `packing: compact` each frame is its own compaction bucket:
  cards float up inside the frame and never leave it, and cards outside never float into it (that is
  the whole point of a group).
- **Cell semantics** (title / zone / order / `enabled` / params) belong to `dashboard.json`, not here.

Not covered on purpose: there is no `ihub wall` CLI face and no MCP tool — the file *is* the interface,
and an agent that can read a repo can edit it.

## Cards: `~/.ihub/services.yaml` + `~/.ihub/links.yaml`

Two plugins read **homepage's own YAML shape**, so an existing `services.yaml` / `bookmarks.yaml` can be
copied in (or pointed at) unchanged. One entry = one wall cell (`svc.<id>` / `link.<id>`).

```yaml
# services.yaml — homepage's shape, including its key names
- 基础设施:
    - Proxmox:
        href: https://192.168.1.140:8006
        description: Proxmox 管理
        ping: https://192.168.1.140:8006        # reachability (TCP) — certificate/redirects do not matter
        # siteMonitor: https://…                # a URL check instead (HTTP status + latency)
        widget:
          type: proxmox                         # API **token**, not a password (see the note below)
          url: https://192.168.1.140:8006
          username: ${SERVICES_PROXMOX_USERNAME} # the token id: user@realm!tokenid
          password: ${SERVICES_PROXMOX_PASSWORD} # the token secret
          node: beelink                         # which node's CPU / memory the card reports
    - 天气:
        href: https://www.open-meteo.com/
        widget:
          type: openmeteo                        # 免 key：只要经纬度
          lat: "31.23"
          lon: "121.47"
    - 茅台:
        widget:
          type: stocks                           # 免 key：给代码就行（600519.SS / AAPL / 0788.HK）
          symbol: 600519.SS
    - AdGuard Home:
        href: https://agh.example.com
        widget:
          type: adguard                          # preset row: url template + JSON paths
          url: http://192.168.1.154              # added under "AdGuard Home" → cell id svc.adguard-home
          username: ${SERVICES_ADGUARD_HOME_USERNAME}
          password: ${SERVICES_ADGUARD_HOME_PASSWORD}
```

```yaml
# links.yaml — homepage's bookmarks.yaml
- 开发文档:
    - GitHub:
        - abbr: GH
          href: https://github.com/
```

| Piece | Behaviour |
| --- | --- |
| identity | the **entry name** is the title; the id is its slug (`AdGuard Home` → `adguard-home`); a name with no ASCII keeps a stable `x-<hash>` id |
| `ping` / `siteMonitor` | `ping` = TCP connect (host, `host:port` or a URL), `siteMonitor` = HTTP status + latency. A dead endpoint is never green |
| `widget` / `widgets` | `type` chooses a **preset row** in `_cards.py:TYPES` (URL template + credential placement + JSON paths + thresholds), so a new product type is one table row, not a file. `widgets:` takes a list; only the first is read for now |
| `fields` | filter which of the preset's values are shown |
| `highlight` | homepage's threshold rules (`{field: {numeric/string: [{level, when, value}]}}`), mapped onto ok/warn/alert |
| `hideErrors` | keep the status dot but hide the failure text |
| `enabled` | homepage's own key, still honored (`false` = the entry stays in the file, no card is drawn). The panel has no field for it any more: hiding a card is the wall's job (edit mode's ✕ / the component library), so the flag only matters for YAML carried over from homepage. A hand-disabled entry keeps a clickable "off" badge in the panel so it can be turned back on |
| credentials | values stay as `${NAME}` in the file and are expanded at request time from the process env or this root's `.env`; a response never carries one |
| `type: proxmox` | **API token only** — PVE's other login (`POST /access/ticket` with a password) needs a POST this reader does not make, so `username` is the token id (`root@pam!tokenid`) and `password` is its secret, which go into `Authorization: PVEAPIToken=…`. An entry that names a bare username warns instead of failing with a bare `401`. One `GET /cluster/resources` feeds the four numbers homepage's card shows: VMs running/total, containers running/total, the node's CPU% and memory% (the token needs `Sys.Audit` on `/`) |
| `insecureTLS` | skip certificate verification for that widget. A preset whose product ships a self-signed certificate (Proxmox) defaults to *skipping* verification; `insecureTLS: false` restores it for that entry |
| `type: customapi` / `http` | the escape hatch: **any** endpoint that answers a single GET with JSON. You declare `url`, optional `headers` (values may be `${VAR}` from `.env`) or `key`, and `mappings` — one `{field, label, format, unit}` per number, `field` a dotted path with list indexes (`chart.result.0.meta.regularMarketPrice`). `format`: `text` / `percent` / `bytes` / `ms` / `duration` / `date`. An entry's own `mappings` always override a preset's |
| unknown type / key / broken entry | a warning, never a blank wall — the card still renders |

CLI: `ihub services list|add|remove`, `ihub links list|add|remove`. Routes: `GET/POST /api/services`
(`/api/links`), `DELETE /api/services/{id}`, `GET /api/services/{id}/probe`.
