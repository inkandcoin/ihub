# The ihub three-face contract (HTTP / MCP / CLI)

Every external interface comes from one declaration: `TOOL_META` in `ihub/server/adapters/<id>.py`
(built-in) or `~/.ihub/plugins/<id>/plugin.json` (third-party). Routes, MCP tools, CLI
commands and dashboard cells are generated from it; adding a tool never edits `ihub/server/main.py`.

## 1. Three faces, one declaration

```text
TOOL_META.faces.routes        → FastAPI routes    (/api/…, registered by main.py)
TOOL_META.faces.mcp           → MCP tools         (ihub mcp, stdio, tools/list)
TOOL_META.faces.cli           → CLI commands      (ihub <cmd>, -j/--json, completion)
TOOL_META.presentation.tiles  → dashboard cells   (provenance + fetch)
```

All faces take parameters from one `params` list (`ihub/server/adapters/params.py`), and a CLI leaf's
`--json` output **is** the HTTP body of its route (locked by `web/verify-cli.mjs`).

## 2. Baseline

| Item | Value |
|---|---|
| Base URL | `http://127.0.0.1:8790` (`ihub gui --port` changes it; Vite proxies `/api` in `--dev`) |
| Listener | `127.0.0.1` only, no auth: same machine + same origin is the trust boundary |
| Host gate | `Host` must be loopback or `*.localhost`, else `400` (DNS-rebinding guard) |
| CORS | `localhost:5173`, `127.0.0.1:5173`, `tauri://localhost`, `http://tauri.localhost` |
| Headers | `/api/*` → `Cache-Control: no-store`; all → `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`; `text/html` → CSP |
| Time zone | ISO-8601 with the machine's local offset (POSIX `TZ` honoured), second precision |
| Docs | `GET /api/docs` (Swagger), `GET /api/openapi.json`; on conflict this document wins |
| Frontend | `web/dist` mounted at `/` when built; `/settings` and unknown `/apps/*` fall back to `index.html` |

## 3. Errors

`ToolError("message", hint="what to do")` on every face:

| Face | Behaviour |
|---|---|
| HTTP | `400` + `{"ok":false,"error":"…","hint":"…"}` (`main.py` exception handler) |
| CLI `--json` | exit `1` + the same JSON on stdout |
| CLI human | exit `1`, `× <message>` + `  <hint>` |
| MCP | the tool's return value `{"error":"…","hint":"…"}` |

| Code | When |
|---|---|
| `200` | normal, including "source unreachable / data stale" (that is cell content, not an error) |
| `204` | `PUT`/`DELETE /capsules/*` succeeded |
| `400` | invalid parameters or business validation (`ToolError`) — also for missing jobs/feeds/remotes |
| `403` | cross-origin write; `/api/*` reached from a capsule; capsule subdomain calling the host API |
| `404` / `405` | unknown dashboard cell/snapshot or capsule path; write method on a read-only path, or deleting a capsule entry html |
| `412` / `413` | `If-Match` mismatch on `PUT /capsules/*`; capsule page over 32 MiB or the sandbox file cap |
| `500` | unexpected exception (standard body, never a stack trace) |

## 4. Declaration anatomy

`params` — `{"name","type","default","required","help","ge","le"}`; `type` is
`str|int|float|bool|list[str]`, `in: "body"` entries carry `fields`, CLI adds `positional|nargs|choices|short`.
Path parameters (`{cell_id}`, `{relpath:path}`) come from the route template; unknown keys fail loudly.

`TOOL_META` — required `id` (`^[a-z0-9][a-z0-9-]{0,63}$`), `name`, `icon`, `description`, `ready`,
`status`; optional `keywords`, `faces`, `presentation`, `config` (values at
`settings.plugins.<id>.<key>`). Third-party manifests also need `trust` (`full|sandbox`),
`enable.default` and `schema: 1` (a manifest with another schema is skipped with a warning, not fatal —
it was installed by another host version).

`presentation.tiles` — one entry per wall cell; `id`, `zone` (`todo|status`), `order`, `title`
(≤16 chars), `href`, `stale_after`, `source`, `group`, `refresh`, `fetch` are required; `critical`,
`enabled`, `params`, `span`, `page` are optional; built-ins may pass a callable (`scheduler` produces
one cell per job).

## 5. Host endpoints

`GET /api/health` → `{"ok":true,"version":"0.1.0","service":"ihub GUI"}`. `GET /api/tools` →
`{"ok":true,"tools":[{"id","name","icon","description","ready","status","keywords"?}]}`; the
declaration's `ready`/`status` resolve per request.

## 6. Settings (`settings.py`)

File `~/.ihub/settings.json` (`IHUB_CONFIG_DIR` / `IHUB_SETTINGS_FILE` override for tests). Keys:
`version`, `hotkeys.{toggle_panel,show_panel,hide_panel}`,
`tray.{close_behavior,left_click,double_click,show_on_start,show_notifications}`, `capsules_dir` (empty = the
default location `<config root>/capsules`), `capsules_enabled`, `capsules_disabled`, `capsules_subdomains`,
`capsules_subdomains_overrides`, `capsules_connect_hosts` (the `host:port` allowlist for a capsule page's
plain-http `connect-src`), `plugins_registry_url`, `plugins_marketplace`,
`ui_language`, `app_name` (empty = the built-in name; the sidebar mark, the page header and the browser tab),
`plugins` — the dotted paths `tauri/src/config.rs` uses.

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/settings` | — | `{"ok","path","settings","schema","warnings"}` |
| PUT | `/api/settings` | `{"key","value"}`, `{"keys":{…}}`, or `value:null` = default | `{"ok","path","settings","changed":[keys],"warnings":[]}` |
| POST | `/api/settings/reset` | `{"key": "…"}`, `{}` = everything | `{"ok","path","settings","reset":"<key or *>"}` |

`schema` = `{version, keys:[dotted…], hotkey_actions, tray_fields, close_behaviors, click_behaviors,
defaults}`. Reads are lenient (a broken value falls back per key into `warnings`); writes validate
everything first and write atomically — one bad item writes nothing.

## 7. Plugins (`plugin_config.py`)

Core plugins are the built-in adapters (`httpjson`, `links`, `rss`, `services`, `vitals`); everything else lives in
`~/.ihub/plugins/<id>/`. `dashboard`, `scheduler`, `capsules`, `commands`, and `settings` are built-in host capabilities. Counts always follow what is installed.

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/plugins` | — | `{"ok","plugins":[{"id","name","icon","config":[…],"tiles":[cell ids]}],"capabilities":[{"id","name","icon","tiles":[cell ids]}]}` |
| GET | `/api/plugin-inventory` | — | `{"ok","plugins":[{"id","name","icon","description","kind","version","installed","enabled","uninstallable","source"}],"config_dir","registry_url"}` |
| GET | `/api/plugin-catalog` | `q`, `refresh` | `{"ok","plugins":[entry + installed, installed_version, update_available, source],"registry_url"}` |
| GET | `/api/plugin-updates` | — | `{"ok","updates":[{"id","source","installed_version","latest_version","update_available"}]}`; `POST /api/plugin-update` with `{"id"}` or `{"all":true}` → `{"ok","updated":[…],"skipped":[{id,reason}]}` |
| POST | `/api/plugin-install` | `{"spec"\|"id"\|"path", force?, ref?}` | `{"ok","id","version","source","restart_required"}` |
| POST | `/api/plugin-remove` | `{"id", purge?}` | `{"ok","id","installed":false,"purged_config","path"}` |

`config` is the declaration only (defaults + help); current values come from `GET /api/settings`.
Install / remove / enable / disable apply **immediately** in the serving process: the backend rebuilds
its routes and `/api/tools` in place, so `restart_required` is `true` only when no live registry was
rebuilt (a CLI install while the GUI runs; also on a broken declaration, which keeps the previous
registry and logs). Core plugins are disable-able but not removable, `plugin-catalog` is 400 without a
registry, and `enable`/`disable` use `plugins.<id>._enabled` (`ihub plugin enable|disable <id>`).

## 8. Dashboard (`dashboard.py` → `_dashboard_sources.py`)

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/dashboard/cells` | `zone`, `status`, `staleness`, `enabled`, `source`, `ids` (≤50, comma), `limit` (1–200, def 200), `offset` (≥0) | `{"ok","generated_at","next_refresh_in","total","count","cells":[Cell]}` |
| GET | `/api/dashboard/cells/{cell_id}` | — | `{"ok","generated_at","cell":Cell}`; unknown → 404 |
| GET | `/api/dashboard/snapshots` | `limit` (1–200, def 30), `before` (cursor id), `flagged` | `{"ok","snapshots":[{"id","captured_at","cell_count","totals":{ok,warn,alert},"flagged"}],"has_more"}` |
| GET | `/api/dashboard/snapshots/{snapshot_id}` | — | `{"ok","snapshot":{…, "cells":[Cell]}}`; unknown → 404 |
| GET | `/api/dashboard/history` | `points` (6–240, def 48) | `{"ok","points","series":{cell_id:{"u","from","to","v":[num…]}}}` — the wall's mini trends: each cell's **leading number** (first metric, else the summary) over the last N snapshots, oldest point first. Homepage-style service and bookmark cards (`svc.*` / `link.*`) are snapshot but never charted: counts of VMs, blocked queries or milliseconds are a figure, not a curve |
| GET | `/api/dashboard/wall` | — | `{"ok","version","config":{theme,packing,pageMode,pageNav,pageRows,sizes,hidden,layout,folders,regions,groups,pages,order},"warnings":[str],"paths":{yaml,layout}}` (creates `wall.yaml` from the commented template on first read) |
| POST | `/api/dashboard/wall` | `{"config":{…same fields…}, "base_version"?}` | the same envelope after writing; `base_version` that is stale keeps the **YAML half** (theme/packing/sizes/hidden) and still applies the **layout half** |

Ordering is fixed: `zone` (`todo` first) → `order` → `id`. Snapshots are `sn_YYYYMMDDTHHMMSS`, written
only by the list route (`snapshot_interval`, 60–3600 s, default 300), keeping 14 days / 2000 entries.

`/api/dashboard/history` is derived from those snapshots and is batched on purpose (one request for the
whole wall, not one per card). A cell appears only with **≥3 readable numbers** whose series actually
moves; `u` is the latest unit (`%`, `G`, `K/s`, or empty) and `v` is scaled to it, so a series that
crossed `M` → `G` stays continuous. A value is charted only when the whole string is a number + unit
(`15.9G`, `17.6K/s`, `100%`, `760`) — prose and durations like `16d 5h` are ignored.

`Cell` required fields (a missing one raises `ToolError`, never a half cell): `id`, `zone`, `order`,
`enabled`, `title`, `status` (`ok|warn|alert`), `summary` (clipped to 80 chars), `detail`
(`[{text,href?}]`, ≤5), `updated_at`, `href`, `stale_after`, `source`.
Server-computed: `staleness` (`fresh` < T, `stale` < 3T, `expired` ≥ 3T), `age_seconds`, `source_error`
(`{message,hint}` or null), `last_attempt_at` (absent until a fetch was attempted).

Rules: a failed fetch is never `ok` (`warn`, then `alert` on ≥2 failures or `critical: true`) and must
set `source_error`; `updated_at` advances only on success; `staleness` is server-side and non-fresh
cells are never better than `warn`; credentials never reach a response (userinfo stripped from `href`,
query strings from `source`). A `fetch(specs) -> {cell_id: result}` returns
`{"ok":true,"status","summary","detail","updated_at"}` or `{"ok":false,"error":{"message","hint"}}`;
a malformed result downgrades only that cell. Groups share one cache entry (TTL = `refresh`,
single-flight, serve-stale-on-error); a cell that has never been fetched (a feed, card or service
added while the app runs) refreshes its group immediately instead of waiting for the TTL — at most
once per 10 s, so a producer that renames cells per request cannot keep the source busy. `~/.ihub/dashboard.json` overrides `enabled`, `zone`,
`order`, `title`, `href`, `stale_after`, `critical` and any declared `params` key per cell; invalid
values fall back.

**The wall's presentation is a pair of files** (File over app, not API state): `~/.ihub/wall.yaml`
(people + agents: `appearance.theme`/`packing`, `pages` names, `cells` order + `size` tiers, `hidden`
ids, plus region names and `cells[].group` membership) and `~/.ihub/wall.layout.json` (the app:
`page/x/y/w/h` per id, icon folders, region boxes). The two halves
carry **disjoint fields**, so a drag and a hand edit never overwrite each other; that is also what makes
the stale-`base_version` rule above safe. Reads are lenient (a YAML syntax error, an unknown size tier
or a broken layout file degrade to defaults and come back as `warnings` — the wall never blanks); writes
are atomic (temp + `os.replace`) and keep the file's comments (``ruamel.yaml`` round-trip). The page
polls this route every 3 s while visible, so editing the file is all it takes — no restart, no
`inotify` dependency. `dashboard.json` (§ above) still owns cell *semantics*; this pair owns placement.

## 9. Capsules (`capsules.py`)

`settings.json: capsules_dir` holds single-file HTML apps (plus the bundled read-only `system` layer).
Every `.html`/`.htm` is a capsule — the scan is the only truth. `POST /api/capsules/import` is an
optional front door that copies a file in, and `capsules.json` (config root, keyed by relpath) only
**decorates** what the scan found (`title` / `icon` / `description` / `order`); it can never add, hide
or resurrect a capsule, and a declared entry whose file is gone is reported as `stale_metadata` and
pruned on the next metadata write.

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/capsules` | — | `{"ok","capsules":[{"id","relpath","name","path","source","writable","enabled","url_path","bytes","mtime","title","icon","description","meta","scope","subdomains","url"}],"capsules_dir","system_capsules_dir","capsule_roots","max_capsules","max_bytes","stale_metadata","configured","problem","problem_detail","configured_path","capsules_enabled","capsules_dir_exists","using_default","default_capsules_dir","recommended_dir"}` (`problem`: `disabled`/`missing`/`not_dir`/`unwritable`/null; a missing default location is `null`) |
| POST | `/api/capsules/ensure` | `{"path"?}` (absolute or `~/…`; omitted = the default location, which also clears any override) | `{"ok","capsules_dir","stored","created","recommended","using_default"}` (mkdir -p + turns `capsules_enabled` on) |
| POST | `/api/capsules/toggle` | `{"id"}` or `{"source","relpath"}`, `enabled` | `{"ok","id","enabled","capsules_disabled"}` |
| POST | `/api/capsules/import` | `{"path"}` **or** `{"filename","content"}` / `{"filename","content_base64"}`, optional `replace`, `meta` | `{"ok","relpath","path","capsules_dir","bytes","replaced","unchanged"?,"capsule"}` (creates the library on demand) |
| POST | `/api/capsules/meta` | `{"relpath","title"?,"icon"?,"description"?,"order"?, "reset"?}` (`null` clears a field) | `{"ok","relpath","meta"}` — 400 for an invalid value (nothing written) or an unknown capsule |
| POST | `/api/capsules/delete` | `{"relpath","remove_data"?}` | `{"ok","relpath","removed":[…] ,"kept_data"}` — user layer only; a bundled capsule → 400 with "disable it instead" |
| GET/HEAD/OPTIONS/PUT/DELETE | `/capsules/{relpath:path}` | — | page or sandbox data file (see below) |

Pages: `GET` returns the entry html verbatim (`no-store`, `ETag`, capsule CSP with `'unsafe-eval'`);
`HEAD` gives headers only; `OPTIONS` returns 200 + `DAV: 1`; `PUT` overwrites the entry file (**never
creates**) or writes a sandbox data file (creates, parents included) → 204 + new `ETag`; `DELETE`
removes sandbox data files only (entry html → 405). `/capsules/pinyin` resolves to `pinyin.html` →
`pinyin.htm` → `pinyin/index.html` → `pinyin/pinyin.html` (trailing slash = directory index; an
explicit path always works).

Boundaries: dot-prefixed entry segments and `..` are rejected, symlinks leaving the root count as
missing, `MAX_APPS = 200`, `MAX_BYTES = 32 MiB`, `MAX_SANDBOX_FILES = 2000`, writes are atomic and keep
permission bits. Isolation has two layers: the per-capsule CSP and the `Referer`/`Sec-Fetch` check —
`/api/*` from a capsule is 403, and `<scope>.localhost` reaches only its own `/capsules/*`.

## 10. Scheduler (`scheduler.py`)

Jobs live in `~/.ihub/schedule.json` (hand-edited: `{"enabled","tick_seconds","jobs":[…]}`,
`command` as an argv array, `schedule` = `{"every","at"}` or `{"cron"}`, `timeout_seconds` ≤ 3600).

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/scheduler/jobs` | — | `{"ok","enabled","tick_seconds","started","config_path","runs_path","now","jobs":[JobView]}` |
| GET | `/api/scheduler/runs` | `job`, `limit` (1–200, def 20) | `{"ok","runs":[RunRecord]}` |
| POST | `/api/scheduler/jobs/{job_id}/run` | — | `{"ok","run":RunRecord,"job":JobView}` (a failed job is still 200) |
| GET | `/api/scheduler/jobs/{job_id}/report` | — | the job's HTML (`text/html`); missing/not `.html`/over 2 MiB → 400 |
| GET | `/api/scheduler/daemon` | — | `{"ok","platform","backend","installed","active","target","config_path","message"}`; `POST …/daemon/install` and `…/daemon/uninstall` return the same shape (`launchd` / `systemd` / `schtasks`) |

`JobView`: `id`, `title`, `description`, `schedule`, `enabled`, `critical`, `ready`, `ready_reason`,
`status`, `summary`, `detail`, `updated_at`, `next_due`, `last_run`, `fail_streak`, `href`, `report`,
`source_error`. `RunRecord`: `job`, `trigger` (`schedule|manual|cli`), `status` (`ok|fail|timeout|error`),
`started_at`, `finished_at`, `duration_ms`, `exit_code`, `timed_out`, `error`, `out_tail` (failure only).
Each job also produces the cell `cron.<id>`.

## 11. RSS (`rss.py`)

Feeds live in `~/.ihub/rss.json`; one feed = one cell `rss.<id>`.

| Method | Path | Input | Response |
|---|---|---|---|
| GET | `/api/rss` | `live` (`true` default; `false` = cache only) | `{"ok","feeds":[Feed],"total","refresh","config_path","live"}` |
| POST | `/api/rss/feeds` | `{"url", id?, title?, limit? (1–20), enabled?}` | `{"ok","saved":true,"feed":Feed}` |
| DELETE | `/api/rss/feeds/{feed_id}` | — | `{"ok","removed","total"}` |
| POST | `/api/rss/feeds/{feed_id}/refresh` | — | `{"ok","feed":Feed}` (bypasses the cache) |
| GET | `/api/rss/items` | `feed_id` (required), `limit` (1–20) | `{"ok","feed","title","site","fetched_at","items":[{"title","href","published_at","published_text"}]}` |

`Feed`: `id`, `title`, `url`, `enabled`, `limit`, `items`, `site`, `fetched_at`, `error` (`{message,hint}`
or null). Posting an existing `id` updates that feed in place (cell position kept); an unreadable feed
is still saved and shows as a `warn` cell with `source_error` — only a parameter error is 400.

## 13. MCP and CLI faces

`uv run ihub mcp` (stdio) exposes core tools `rss_list`, `rss_add`, `rss_remove`, `rss_items`; installed third-party plugins append theirs
(`memos_list`, `zdic_lookup`, `sp_tasks_today`, …). Tool names are unique process-wide (duplicates
fail at startup); `tools/list` is authoritative.

| Command | Source | Leaves |
|---|---|---|
| `gui`, `mcp`, `completion`, `plugin` | hand-written (`ihub/cli/main.py`) | `gui --port --no-open --dev`; `completion zsh\|bash`; `plugin list\|search\|info\|install\|remove\|update\|enable\|disable\|registry` |
| `rss` / `schedule` | `faces.cli` of the matching adapter | `list\|add\|remove\|refresh\|items` / `list\|run\|tick\|daemon` |

Every declared leaf has `-j/--json` (before or after the leaf). Exit codes: `0` success, `1`
`ToolError`, `2` argparse usage error. Completion scripts are rendered from the parse tree.
`zdic`, `memos`, `sp` and `chrome-doctor` come from third-party plugins when installed; they are not part of the core contract.
A third-party tool has no host panel: the page shows the "no panel yet" placeholder until the host grows a
dynamic panel loader (panels live with the plugins, see `ihub-plugins/ihub-plugins` `docs/panels.md`).

## 14. Launcher command runner (`commands.py`)

Capability-style module (no launcher tool entry, no `TOOL_META`): the launcher can run any declared
`faces.cli` command in-process. `zdic 汉` typed in the launcher is the same leaf, the same
`argparse` translation (`generate.build_leaf_parser`) and the same handler as `ihub zdic 汉` — not a
shell, not a subprocess, not a second parser.

| Endpoint | Body | Notes |
|---|---|---|
| `GET /api/commands` | `{ok, commands:[…]}` | read-only catalog of every installed/enabled command |
| `POST /api/commands/run` | `{command, sub?, argv:[…]}` → `{ok:true, result:{…}}` | `result.ok` is the **command's** outcome |

Catalog entry: `command`, `tool`, `icon`, `name`, `help`, `ready`, `status`, `panel` (same URL
`/api/tools` reports, empty when the tool has no screen), `interactive`, `params` (the declaration
plus a resolved `required`), `subcommands[{name, help, interactive, implicit, params}]`. The catalog follows
the plugin set live (registry-change hook); `/api/tools` carries the same command name as
`command` for tools that declare one, so the launcher can hint "space for arguments".

`argv` is an **argument vector, never a shell string** (no quoting, no interpolation, no shell).
The server passes it to the leaf's argparse declaration, so nargs/choices/defaults/types cannot
drift from the CLI. `result`: `ok`, `exit`, `command`, `sub`, `argv`, `text` (captured stdout),
`stderr`, `data` (stdout parsed as JSON when it was), `error`, `hint`, `truncated`, `duration_ms`.

Execution rules: one process-wide lock (stdout capture is global), stdin replaced with an empty
stream (an interactive command gets `EOF` → "run it in a terminal" instead of hanging), output
capped at 256 KiB, argv capped (64 tokens / 8000 chars). `interactive: true` on a face or
subcommand refuses the run up front with the same hint. Invalid requests (unknown command,
missing subcommand, empty command) are `400`; a command that fails is a normal `200` whose
`result.ok` is `false` — the launcher must be able to show the output of a failure.

A subcommand may be declared `implicit: true` (at most one per command): when the token after the
command matches no subcommand name, the remainder becomes that subcommand's arguments
(`memos 今天` → `memos new 今天`). An empty token still lists the subcommands, so the shortcut never
hides them.

The frontend parser (`web/src/commandPalette.ts`) is a pure function over the query text: the
first token must equal a command name exactly, then subcommands match by exact name / unique
prefix, then positional params consume tokens in declaration order (`nargs: "*" / "+"` takes the
whole remainder). A space is a character, not an action — backspace, pasting a whole line and
editing in the middle all re-derive the same state.

## 15. Verification

```bash
uv run ihub gui --no-open &                 # backend for the checks below
cd web && node verify-cli.mjs               # MCP tools/list + CLI --json ≡ HTTP body
cd web && npm run build && npm run smoke    # type check, build, headless end-to-end
make verify-backend verify-plugins verify-settings
```

Point `IHUB_CONFIG_DIR` at a temporary directory whenever settings are written; use `--noproxy '*'`
on every curl and `curl -G --data-urlencode` for non-ASCII query parameters.
