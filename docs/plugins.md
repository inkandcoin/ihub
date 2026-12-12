# Plugins

A plugin = one directory + `plugin.json` (declaration) + `plugin.py` (code). The **three faces** (HTTP routes / MCP tools / CLI commands) and the **dashboard tiles** are generated from the declaration; no host file has to change. Built-in adapters are loaded by the same discovery function, so "core" is just "the plugin lives in the package".

## 1. Kinds and location

| Kind | Where | Install / remove | Notes |
| --- | --- | --- | --- |
| **core** | `ihub/server/adapters/<id>.py` (in the wheel) | never installable/removable; **disable only** (`plugins.<id>._enabled=false`) | `httpjson`, `links`, `rss`, `services`, `vitals` (`dashboard` and `scheduler` are built-in host capabilities, not plugins) |
| **non-core** | source: `ihub-plugins/ihub-plugins` (hosted samples) or the plugin's own `owner/repo`; effective copy: `<config>/plugins/<id>/` | `ihub plugin install/remove` | not shipped in this repo or the wheel |

The config root is `IHUB_CONFIG_DIR` (default `~/.ihub`).

```text
<config>/plugins/<id>/
├── plugin.json     # declaration: id/name/icon/description/trust/enable/kind/faces/presentation/config
├── plugin.py       # code: TOOL_META hooks (ready/status) + handlers + fetch functions
└── disabled        # optional: present = not loaded (escape hatch, outranks the config switch)
```

Load semantics: `plugin.json` is re-read on every discovery (edit → next request picks it up); `plugin.py` is exec'd once per file version (key = path + mtime + size, so a reinstall/update loads the new code; a failed import is cached and warned once). A manifest this host cannot use — an unsupported `schema`, a `min_ihub` above the running version, an `api` above `1` — is **skipped with a warning** rather than made fatal: the plugin was installed by another host version, and the way out is to reinstall it (`ihub plugin install <id> --force`). Making it fatal would take the whole `ihub` CLI down with it, including that very command. A manifest that is *malformed* (a missing/ill-typed field) still fails loudly. Install / remove / enable / disable run through the registry hook (`adapters.on_registry_change`): the GUI backend rebuilds its routes and `/api/tools` in place, so no restart is needed there. A change made in **another** process — a CLI install, an agent dropping a directory into `<config>/plugins/`, a hand-written `disabled` file — has no hook to call, so the GUI backend watches the directory instead: every `/api/` request compares the plugin directories' mtimes (stat-only, at most once every 2s) and rebuilds the registry when they differ, and the UI polls `/api/tools` every 15s to repaint the sidebar. So "install in a terminal" and "it is in the sidebar" are one action, no restart. Directory name must match `^[a-z0-9][a-z0-9-]{0,63}$`, equal `id`, and not start with `.`/`_`.

## 2. `plugin.json` (schema 1)

| Key | Type | Semantics |
| --- | --- | --- |
| `schema` | `1` | only schema 1 is accepted; another schema is skipped with a warning (installed by another host version — reinstall the plugin), `version`/`min_ihub`/`api` are part of it |
| `version` | `x.y[.z]` | **required at schema 1** and used for update comparison; every plugin of this project currently declares `0.1.0`, so a bumped plugin is the only thing that reads as "update available" |
| `min_ihub` / `api` | string / int | below host version, or `api` > `1`: not loaded. `min_yhub` is the pre-rename spelling and is still accepted as an alias (normalized to `min_ihub` on load, so plugins installed before the rename keep working) |
| `author` / `homepage` / `license` | string | metadata for the marketplace |
| `id` | string | `^[a-z0-9][a-z0-9-]{0,63}$`, **must equal the directory name** |
| `name` | string | display name, ≤30 chars |
| `icon` | string | icon name from `web/src/components/icons/Icon.tsx` — the drawn set is `ICON_NAMES` there (a single emoji/glyph is also accepted), ≤32. A name that is not drawn silently falls back to the generic plugin icon, so a new icon means adding its glyph to that file; `make verify-icons` fails on a declared name with no glyph |
| `description` | string | one line, ≤120 chars, shown in `/api/tools` |
| `keywords` | string | launcher search words, **one space-separated string** |
| `trust` | `"full"` \| `"sandbox"` | **required**; label only — no isolation either way |
| `enable` | `{"default": bool}` | default enabled; config switch and `disabled` file outrank it |
| `kind` | `"core"` \| `"third-party"` | default `third-party`; `core` makes `plugin remove` refuse |
| `faces` | object | `routes` / `mcp` / `cli`, each optional (§3) |
| `presentation` | object | `launcher` (bool, type-checked only), `icon`, `tiles` (§4), `panel` (accepted, **not read** — see §4.1) |
| `config` | array | `[{key, type, default, help}]` for `plugins.<id>.*` (§5) |

Any key not in this table is an error (`ValueError` naming `<id>/plugin.json.<field>`) — typos are never ignored. One directory = one tool: `TOOL_METAS` (batch) is rejected.

## 3. The three faces

`faces.*.handler` and `tiles[].fetch` are **function names in `plugin.py`**, resolved to callables at load; unresolved = `ValueError` with the location.

**params** (shared by all faces, `ihub/server/adapters/params.py`), `list[dict]`:

| Key | Faces | Notes |
| --- | --- | --- |
| `name` / `type` | all | identifier, unique per face; `str`/`int`/`float`/`bool`/`list[str]` |
| `default` / `required` / `help` | all | optional params need a `default` (CLI positionals excepted); `required: true` + `default` is an error |
| `ge` / `le` / `nullable` | all | bounds (HTTP validation only), Optional wrap |
| `in` / `fields` | HTTP | `query` (default) or `body`; a `body` item carries `fields` instead of `type` |
| `positional` / `nargs` / `choices` / `short` | CLI | positional args, `*`/`+`/`?`, enum, short flags |

**routes** — `{"method", "path", "handler", "params"}`; method in GET/POST/PUT/DELETE/HEAD/OPTIONS, path starts with `/`. Path params (`{id}`) are extracted from the template automatically — don't declare them. The endpoint's `__signature__` is rewritten from `params` (FastAPI binds/validates from it). Two plugins on the same method+path = startup `ValueError`.

**mcp** — `{"name", "description", "handler", "params"}`; name `^[a-z0-9][a-z0-9_-]{0,63}$`, description required (goes into `tools/list`), unique across plugins. With `params`, the signature is generated; without, the function's own signature is used.

**cli** — `{"command", "help", "handler", "params", "subcommands", "interactive"}`; either a face-level `handler` or `subcommands`, each subcommand with its own `handler`. Every leaf gets `-j/--json` automatically, and shell completion words are generated from these declarations. Handler convention: returning `int` = exit code (you printed the text); returning `dict`/`list` = the generator prints JSON; if the signature has `json_out`, `--json` is passed in. **`--json` output must equal the HTTP body** (feed one shared view function to both faces).

**The launcher runs the same leaf.** `GET /api/commands` publishes this declaration (normalized) and `POST /api/commands/run` takes `{command, sub?, argv:[…]}` and executes it in-process with the CLI's own parser — see `api-contract.md` §14. Nothing else is needed for a command to become runnable from the launcher: declare `faces.cli`, and typing `<command> ` in the launcher shows its subcommands / parameters.

Mark **one** subcommand `"implicit": true` when omitting it is the common case: `memos 今天` then
runs `memos new 今天` (the whole remainder becomes that subcommand's arguments, and the launcher shows
the real name `new` as a segment). An unknown token never silently picks a random subcommand — it falls
back only when exactly one subcommand is declared implicit. The launcher still lists the subcommands
when nothing has been typed after the command, so the shortcut stays discoverable.

Mark a leaf (or a subcommand) `"interactive": true` when it needs a real terminal (`input()`, a password prompt, a pager). The launcher then refuses it with "run it in a terminal" instead of feeding it an empty stdin. Commands that read stdin **only when given no words** (like `zdic`) need no flag — the launcher always passes arguments, and an empty run is an argparse usage error, shown as such.

Raise `ToolError("plain language", hint="what to do")` — it is translated per face (HTTP 400 `{ok:false,error,hint}`, CLI stderr + exit 1, MCP error result). Anything else becomes a 500; funnelling low-level exceptions is the plugin's job.

## 4. Dashboard tiles: `presentation.tiles`

Tiles are the **first-class producers** of wall cells; the center only does registry + TTL cache + aggregation.

| Field | Req | Semantics |
| --- | --- | --- |
| `id` | ✅ | `^[a-z0-9][a-z0-9._-]{0,63}$`, unique across all plugins |
| `zone` | ✅ | `todo` \| `status` (primary sort key) |
| `order` | ✅ | int ≥0, sort within the zone |
| `title` | ✅ | ≤16 chars |
| `href` | ✅ | deep link (userinfo stripped) |
| `stale_after` | ✅ | seconds |
| `source` | ✅ | source id = `?source=` filter key |
| `group` | ✅ | fetch set: one TTL cache + single flight per group |
| `refresh` | ✅ | group refresh interval / cache TTL (first spec in the group wins). A cell nobody has fetched yet — one your producer adds while the app runs — is fetched on the next wall request instead of waiting out the TTL |
| `fetch` | ✅ | function name in `plugin.py` (built-ins may pass a callable) |
| `critical` | ❌ | one failure → `alert` (otherwise ≥2 in a row) |
| `enabled` / `span` / `page` / `params` | ❌ | off-screen flag, `sm/md/lg/full`, default page, fetch params |

### 4.1 `presentation.panel` — the plugin's own screen

A plugin can ship its tool page as **one self-contained HTML file**:

```jsonc
"presentation": { "panel": "panel/index.html" }
```

The host serves it at `GET /api/plugins/<id>/panel` (`text/html`, `Cache-Control: no-store`, its own CSP) and `/api/tools` then carries the URL for that tool. **That URL is on the plugin's own origin** (`http://<id>.plugins.localhost:<port>/api/plugins/<id>/panel`), and on that origin the server answers only the plugin's own routes plus `GET /api/settings` / `GET /api/health` — so a panel cannot read another plugin's data, the plugin manager or anything else the host owns. See [`plugin-trust.md`](plugin-trust.md) for the tiers and for `settings.panel_isolation` (the escape hatch that restores the old same-origin behaviour). The workbench renders that URL in an `<iframe class="tool-panel-frame">`; a tool with neither a core panel nor a declared one still shows the "no panel yet" placeholder.

Why an iframe instead of importing the plugin's React component: the frontend is compiled into the host bundle at build time, so a runtime `import()` of third-party code would tie every plugin to this repository's React tree, component paths and i18n provider — and a plugin written in anything else could not ship a screen at all. An iframe has exactly one contract, the HTTP API, which the plugin already speaks. The panel reaches its **own** `/api/<plugin>/*` routes (same origin as itself) and reads the UI language from `/api/settings`; anything else is refused by the host, and no remote `fetch` is allowed.

The file is resolved against the tool's own root: a **built-in** tool ships it inside the package
(`ihub/_data/panels/<id>/`), a plugin keeps it in `<config>/plugins/<id>/`. Both are served at the same URL, on the same
isolated origin, with the same CSP — moving a capability out of the marketplace into the core does not move its screen.
Rules the loader enforces at startup (a bad declaration is red, never a dead page): the value is a string, a relative path
inside that root (no `..`, no absolute), and the file exists. `panel/index.html?q=你` is the plugin's own business — `zdic` uses it for shareable deep links.

Serving is gated on the **loaded** plugin set, not on the directory: a plugin marked `disabled` leaves its files in place, and its panel must disappear with its tool. Every "no screen here" case — unknown id, installed but not loaded, no declaration, file deleted after install — answers **404**, so a script can tell "gone" from "the host broke".

The plugins hosted in [ihub-plugins/ihub-plugins](https://github.com/ihub-plugins/ihub-plugins) ship their own
screens — [hello](https://github.com/ihub-plugins/ihub-plugins/tree/main/hello) (the starter sample, the
smallest complete panel), [zdic](https://github.com/ihub-plugins/ihub-plugins/tree/main/zdic) (character
lookup, `?q=` deep links) and [weather](https://github.com/ihub-plugins/ihub-plugins/tree/main/weather)
(one card per location) — and the built-in `httpjson` ships one from `ihub/_data/panels/httpjson/`.
Memos ships one from its own repository, [`ihub-plugins/ihub-plugin-memos`](https://github.com/ihub-plugins/ihub-plugin-memos).
Each is a single HTML file with no build step; the index's `subdir` is what points at one plugin inside
the shared repository.

`cells.<id>.*` in `dashboard.json` always wins last (`enabled/zone/order/title/href/stale_after/critical` + same-named `params` keys).

**fetch contract** — plain dict keyed by tile id (`specs` = the tiles of this group sharing this fetcher):

```python
def fetch_x(specs):
    cid = specs[0]["id"]
    return {cid: {"ok": True, "status": "ok",            # ok | warn | alert
                  "summary": "3 open · 1 due",            # clipped to 80 chars
                  "detail": [{"text": "…", "href": "…"}], # ≤5 rows on screen
                  "embed": {"html": "…", "height": 160},  # optional: a card that draws itself
                  "updated_at": 1727770000.0}}            # optional epoch seconds
    # failure: {cid: {"ok": False, "error": {"message": "…", "hint": "…"}}}
```

* A tile id missing from the result = that cell failed. Bad shape / illegal `status` / non-numeric `updated_at` degrades **only that cell** (human `source_error` + one log line).
* `fetch` raising fails **the whole group** ("source unreachable"); the endpoint still returns 200. Convert network errors into a dict/ToolError.
* Staleness: `age < stale_after` fresh, `< 3×` stale, beyond expired (summary gets "(data is stale)", status ≤ `warn`). A missing `updated_at` means "just read"; on failure the last success is kept.
* `embed` hands the card its own HTML (≤64 KiB), rendered in a sandbox with no origin and no network;
  data reaches it over `postMessage`. See [`plugin-trust.md`](plugin-trust.md) §Embedded cards.
* `group == "probe"` with `params.probe_url`: `source` becomes `probe:<url>` and `href` follows it.

## 5. `plugin.py` and config

```python
from ihub.plugin_api import ToolError   # only public host module for external plugins
# `yhub.plugin_api` — the pre-rename name of that module — still resolves to the same object,
# so plugins written before the rename keep importing and keep raising the class the host catches.

def fetch_x(specs): ...                 # tiles[].fetch / faces.mcp[].handler / faces.cli leaf
TOOL_META = {"ready": _ready, "status": _status}   # code hooks only — nothing else
```

* `TOOL_META` knows only `ready` / `status` (callable or str/bool; anything else = `ValueError`); write `TOOL_META = {}` when you have no hooks (falls back to ready/ready). They must not raise (that would 400 `/api/tools`) — return `(False, "plain language — what to do")` instead.
* Dependencies: stdlib + what the host already ships (`fastapi`, `pydantic`, `uvicorn`, `mcp`, `requests`). Plugins run in the host interpreter — never `pip install` from a plugin.
* Config values live at `plugins.<id>.*` in `settings.json`; read with `read_value(read_settings()[0], "plugins.<id>.<key>")`. Declarations come from `plugin.json` (`config`, external) or `TOOL_META["config"]` (core) and are served by `GET /api/plugins`; values go through `GET/PUT /api/settings` (`value: null` restores the declared default). Undeclared keys under `plugins.<id>.*` are accepted (open namespace); declared ones are type-checked (`str`/`bool`/`int`).

## 6. Installing, lock file, registry

```bash
ihub plugin list [--updates] [--json]     # core + installed + installable
ihub plugin search <kw> | info <id|owner/repo>
ihub plugin install zdic                  # registry id
ihub plugin install owner/repo[@ref][#subdir] | https://github.com/owner/repo   # flags: --ref, --force, --yes
ihub plugin install /path/to/plugin       # local dir; add --id <plugin-id> when the folder is
                                          # named after a repo (ihub-plugin-weather) and not the plugin
ihub plugin update <id> | --all ; remove|uninstall <id> [--purge] ; enable|disable <id>
ihub plugin registry get|set <url>|clear
```

`--force` overwrites an existing (or pinned) install; `remove` keeps the plugin's config section, `--purge` deletes it. `update` covers registry + unpinned GitHub sources; a pinned `@ref` is skipped, and local installs never auto-upgrade. The UI's plugin manager (`/api/plugin-inventory`, `/api/plugin-catalog`, `/api/plugin-install`, `/api/plugin-remove`, `/api/plugin-update`) uses the same backend functions; the enable toggle writes `plugins.<id>._enabled`.

Install records live in `<config>/plugins.lock.json`:

```jsonc
{"schema": 1, "plugins": {"zdic": {"source": "registry",   // registry | github | local
  "spec": "zdic", "version": "0.1.0", "repo": "ihub-plugins/ihub-plugins", "ref": "zdic-v0.1.0",
  "registry_id": "zdic", "sha256": "…", "pinned": true, "installed_at": 1760000000}}}
```

A plugin **hosted** in `ihub-plugins/ihub-plugins` is installed from that one repository (`repo` + `subdir`
in the registry entry, a `zdic-v…` tag as `ref`). A plugin with its own repository is installed by spec —
`ihub plugin install owner/repo[@ref]` — and the official index does not have to list it.

Registry (marketplace index) is a static JSON at `plugins_registry_url` — `{"schema": 1, "plugins": [{id, name, description, author, version, repo|archive, subdir, ref, min_ihub}]}` (sample: `examples/registry.example.json`). Each entry needs `id` plus one of `repo`/`archive`/`pypi`; **`pypi` entries and `pypi:` specs are rejected — PyPI is not a supported plugin source**. Cached 5 minutes; network failures fall back to the last cache.

The default is the official index, `https://raw.githubusercontent.com/ihub-plugins/ihub-plugins/main/registry.json` (`DEFAULT_REGISTRY_URL` in `settings.py`), so `ihub plugin search` and `ihub plugin install <id>` work with no configuration at all. Three things follow from that:

* `plugins_marketplace` (default `true`) is the switch: set it to `false` and the host stops fetching — installs by id stop resolving. It is a separate key because an empty URL cannot mean "off": every settings file written by an earlier build has `""` stored there, and that has to keep meaning "the official index". `ihub plugin registry off` / `on` flips it.
* Entries pin a **`ref`** (a tag) where the repository has one, so installing by id fetches exactly the version the index names instead of whatever the default branch is today.
* The index is a *moving document* behind a 5-minute CDN cache, so an edit is not visible instantly — and drift in it decides what everyone installs. That is why `ihub-plugins` runs `scripts/verify-registry.py` (`--network` included) on every push and once a day: an entry must match the plugin's own `plugin.json` (`version`, `min_ihub`, `id`), and this repository's plugin bumps ship their index edit in the same commit.

## 7. Failure semantics and trust

| Situation | Behavior |
| --- | --- |
| `disabled` file | not loaded (checked before everything else) |
| bad directory name / no `plugin.json` | skip + warning (not a plugin directory) |
| `enable.default = false` | skip + one log line |
| bad `plugin.json` (JSON, unknown key, field) / no `plugin.py` | `ValueError` locating `<id>/plugin.json.<field>` — startup red, never silent |
| `plugin.py` import raises | that plugin skipped + warning once; the rest keeps running (edit the file — the cache key carries mtime/size — or restart to retry) |
| declaration field in `TOOL_META` | `ValueError` → `<id>/plugin.py.TOOL_META` |
| unresolved `handler`/`fetch` name, colliding MCP name / CLI command / route / tile id | `ValueError` naming the location and both ids |

`trust: full` vs `sandbox`: identical privileges — Python plugins are arbitrary code in the host interpreter. `full` = "installing means trusting"; `sandbox` is an honest label only (**the host does no isolation**). `plugin.json` is read before any import, so gating fields (`id`/`trust`/`enable`) can't be bypassed by broken code. Downloads (registry/GitHub) are validated first: temp extraction rejecting `..`/symlinks/device files, capped at 32 MiB / 5000 files, then atomically swapped in.

## 8. Verifying

`make verify-plugins` runs `scripts/verify-plugin-install.py` (offline: manifest v2, registry, archive, lock) and then `web/verify-plugins.mjs`, which picks a free port, starts its own backend and an isolated config root, installs `web/fixtures/example-plugin/`, then asserts: the launcher entry, both tiles (one always-green, one always-failing → `source_error` with message + hint), MCP tool, CLI subcommand + `--json`, the config declaration; the `disabled` escape hatch removes all of them; a bad import is skipped while a bad declaration raises with a location; and `git status --porcelain` is unchanged afterwards. Plugins are installed only under the config root — the repo stays clean.

## 9. Translating a plugin

A plugin owns its strings — the host cannot know what a third-party plugin says. Core adapters declare the same `@key` form (`tools.<id>.…`, see [`i18n.md`](i18n.md)); a plugin's keys live under its own namespace, so translations travel **with the plugin**:

```text
<plugin-id>/
  plugin.json
  plugin.py
  locales/en.json      # flat {"key": "text"}; {param} placeholders are filled by the host
  locales/zh-CN.json
```

The host registers the catalogs as `plugins.<id>.<key>` when the plugin loads, and resolves every `@key` it finds in the manifest:

| Where | Example |
| --- | --- |
| `name`, `description` | `"name": "@name"` |
| tile title | `"title": "@tile.tasks.title"` |
| config help | `"help": "@config.token.help"` |
| route / MCP / CLI `help` and `description`, params, body `fields`, CLI subcommands | `"help": "@param.traditional"` |

In code, `translator` binds the namespace once:

```python
from ihub.plugin_api import ToolError, translator

t = translator("zdic")
raise ToolError(t("err.no_word", word=word), hint=t("err.hint.network"))
```

Three rules that follow from how this is wired:

* **`@key` is resolved before the manifest is validated**, so `title` (≤16 chars) and `description` (≤120) limits apply to the translated text, not to the placeholder.
* **A missing key is a startup error** naming `<id>/locales` and the keys, not a silent `@key` on screen.
* **`keywords` stay bilingual** in one string (`"zdic handian 字典 查字"`): they are search terms for the launcher, not display text.
* **Log lines and docstrings are not translated** (`docs/i18n.md`: developer-facing). Only what a user sees goes through the catalog.

**A plugin can declare N wall cells.** `plugin.json` is JSON, so `presentation.tiles` there can only be
a **fixed list**. To emit one cell per configured item — the way core adapters produce `rss.<feed>` and
`cron.<job>` — plugin.py exports a **producer** in `TOOL_META`:

```python
# plugin.py
TOOL_META = {
    "ready": lambda: True,
    "status": _status,          # what /api/tools shows
    "tiles": _tiles,            # () -> [tile, …]; re-run on every discovery pass
}
```

The producer **wins** over the manifest's static list, and its output goes through the same `check_tiles`
validation a core adapter's does (`zone` / `order` / `title` / `source` / `refresh` / `fetch` / `span` /
`page`), so a bad tile still fails loudly at discovery. A tile's `fetch` takes the whole batch and
returns `{cell_id: ok(...) | err(...)}`, exactly like `rss.fetch_rss`.

A worked example is the [`weather` plugin](https://github.com/ihub-plugins/ihub-plugins/tree/main/weather)
— CLI + panel + one cell per location, all reading one config file (third-party plugins live in
`ihub-plugins/ihub-plugins`, never in this repository).

Registry entries are fetched, never installed, so they cannot use `locales/`: they carry `name`/`description` in English plus optional `name_zh`/`description_zh`, and the host picks by `ui_language`.

The plugin repository verifies all of this with `python3 scripts/verify-i18n.py`: locale parity, every `@key` and every `t("…")` call site defined in both languages, no user-facing Chinese literal left in code, and registry entries bilingual.

## 10. Developing a plugin locally

Two things make a plugin look "live" and each is worth knowing separately:

| Change | Picked up without a restart? |
| --- | --- |
| `plugin.py` handler body | no — the route holds the function object it registered, and the module cache is keyed on path + mtime + size, so a same-size edit inside one mtime tick is not even noticed. Use `make dev-plugin` (uvicorn `--reload`) while developing |
| `plugin.json` (manifest), `locales/*.json` | yes, within ~2s — the manifest is re-read on every discovery round, and editing it bumps the directory mtime the host watches |
| installing / removing / enabling a plugin **from the UI** | yes — the registry hook rebuilds adapter routes in-process |
| installing / removing / disabling from the CLI (or by copying a directory in) | yes, within ~2s — the backend spots the directory change itself, and the sidebar follows on the UI's 15s poll (`make verify-plugin-hotload` asserts both) |

So the loop is "save → process restart", and the only question is making that restart automatic and isolated:

```bash
make dev-plugin PLUGIN=~/Projects/ihub-plugins/zdic        # backend on 8790, config root build/dev-config
cd web && npm run dev                                        # UI on 5173, proxies /api to 8790
```

`scripts/dev-plugin.sh` symlinks the plugin directory into `build/dev-config/plugins/<id>` (gitignored, never `~/.ihub`), exports `IHUB_CONFIG_DIR` + `IHUB_LANG`, and runs uvicorn with `--reload` over the plugin directory plus `ihub/server/adapters`. Symlink instead of copy because a copy silently diverges from the checkout you are editing; `--reload-include '*.json'` because uvicorn only watches `*.py` by default and the catalogs are JSON.

A broken manifest or a missing `@key` is fatal at startup by design, so the reload gives you the error instead of a half-new process. Stop the installed app first (it holds 8790), and check the two verifications that a plugin repository carries:

```bash
python3 scripts/verify-i18n.py          # catalogs, @keys, call sites, leftover Chinese
python3 scripts/verify-host-load.py     # loads into a real host, en + zh-CN, temp config root
```
