# AGENTS.md

The working handbook for agents and newcomers. Product overview: [`README.md`](README.md); module and data-flow details: [`docs/architecture.md`](docs/architecture.md).

## Naming (authoritative)

- **One lowercase name, everywhere**: `ihub` is the repository, the single top-level package `ihub/` (PyPI distribution `inkandcoin-ihub`), CLI command, config root `~/.ihub`, environment prefix `IHUB_`, the product name in UI copy and prose, `ihub.app`, and the signing identity `ihub Local Dev`. No capitalised variant (`I-Hub`, `Y-Hub`) anywhere. The GitHub organisation is `inkandcoin` (`inkandcoin/ihub`, `ihub-plugins/ihub-plugins`).
- Keep real service hosts verbatim in code and config; use `example.com` in docs, logs and commits.

## Repository map

| To change… | Go to |
| --- | --- |
| A tool's capability (routes / MCP / CLI / data) | `ihub/server/adapters/<id>.py` |
| A tool's icon | `TOOL_META.icon` in `ihub/server/adapters/<id>.py` **and** `web/src/components/icons/Icon.tsx` (a name is contract: `ToolIcon` falls back to the generic plug when the glyph is missing — `make verify-icons` fails on it) |
| Backend startup, adapter discovery, the MCP server, serving the frontend | `ihub/server/main.py`, `ihub/server/adapters/__init__.py`, `ihub/server/mcp_server.py` |
| CLI commands and `--json` output | `ihub/cli/<name>.py`, `ihub/cli/generate.py` |
| Wall cell aggregation and the registry | `ihub/server/adapters/_dashboard_sources.py`, `_cell_fetch.py` |
| User-declared cards (`services` / `links`, homepage's YAML shape) | `ihub/server/adapters/_cards.py`, `_yaml_io.py`, `services.py`, `links.py` |
| Wall look and layout (`wall.yaml` + `wall.layout.json`, hot reload) | `ihub/server/adapters/_wall_config.py`, `web/src/panelPrefs.ts`, `web/src/App.tsx` |
| Plugin install/remove/registry/update, public plugin API | `ihub/server/adapters/plugin_manager.py`, `plugin_config.py`, `plugin_api.py` |
| Capsule hosting (`/capsules/*`) | `ihub/server/adapters/capsules.py` |
| Config read/write | `ihub/server/adapters/settings.py` (backend), `tauri/src/config.rs` (shell) |
| Frontend UI / API calls / shell bridge | `web/src/App.tsx`, `web/src/components/`, `web/src/api.ts`, `web/src/tauriBridge.ts` |
| Tray, hotkeys, launching the backend | `tauri/src/tray.rs`, `hotkeys.rs`, `backend.rs`, `main.rs` |
| Packaging and acceptance | `pyproject.toml`, `Makefile`, `packaging/`, `web/*.mjs`, `tauri/scripts/verify-*.sh` |

## Two iron rules

1. **Capabilities live in `ihub/server/adapters/`; the UI only renders them.** A shell command, HTTP request or path resolution inside the UI is a bug.
2. **Add tools without touching old tools.** Only new files, plus one rendering line in the content area of `web/src/App.tsx`. `ihub/server/main.py` does not change: adapters are discovered automatically.

## Adding a tool

1. `ihub/server/adapters/<id>.py` exports `TOOL_META`: `id` / `name` / `icon` / `description` / `ready` / `status`, plus `faces` (`routes`, `mcp`, `cli`) and `presentation.tiles` when it produces wall cells.
2. `web/src/api.ts`: add types and the calling function.
3. `web/src/components/<Id>.tsx` + one rendering line in `App.tsx`.
4. Raise failures as `ToolError("human-readable error", hint="what to do")`; to reuse CLI logic import it (`from ihub.cli.xxx import …`), never copy it. Parameters use the shared format in `ihub/server/adapters/params.py`; the three faces are locked by `cd web && node verify-cli.mjs` (`--json` body ≡ HTTP body). A module may also declare only `ROUTES` (capability-style, no launcher entry).

## Wall cells

Declare one entry in the adapter's `presentation.tiles`: `id` / `zone` / `order` / `title` / `href` / `stale_after` / `source` / `group` / `refresh` / `fetch`. The producer declares its own cells; `_dashboard_sources.py` only registers and aggregates. A failed fetch must surface `source_error` + `hint`, never fake green.

## Plugins

**Core** plugins are the built-in adapters that declare `TOOL_META` (`httpjson`, `links`, `rss`, `services`, `vitals`): shipped with the software, disable-able, never removable (`dashboard`, `scheduler`, `capsules`, `commands`, `settings` are built-in host capabilities, not plugins). **Third-party** plugins live in the separate repository `ihub-plugins/ihub-plugins` and are installed into the config root with `ihub plugin install <id | owner/repo | path>`. The authoritative classification is whatever `ihub plugin list` prints. Cell counts and tool counts vary with what is installed — never hardcode them.

**`presentation.panel` is one self-contained HTML file, resolved against two roots.** A built-in tool ships it inside the package
(`ihub/_data/panels/<id>/index.html` — `httpjson` is the first); a third-party plugin keeps it in its own directory
(`ihub-plugins/ihub-plugins/<id>/panel/`, copied to `<config>/plugins/<id>/` on install). The host serves whichever exists at
`/api/plugins/<id>/panel` on that tool's isolated origin, and the workbench shows it in an iframe — a tool that declares no
panel says "no panel yet". Either way nothing in the React tree needs a port for a new screen. So a plugin's four faces are all real and independently optional: `faces.routes` (HTTP), `faces.cli` (a `ihub <command>` subcommand), `faces.mcp` (MCP tools), `presentation.tiles` (wall cells) and `presentation.panel` (its own screen). A plugin that declares none of them still works — it just has no face.

## Capsules

Point `settings.json: capsules_dir` at a directory of single-file HTML apps: they are served verbatim at `/capsules/<path>` and a `PUT` saves back to disk. The scan is the only truth about *which* capsules exist; `POST /api/capsules/import` (front door, creates the library on demand) and `capsules.json` (declared name/icon/description/order, data layer in `_capsules_import.py`) only add and decorate — never gate. Isolation has two layers: per-capsule CSP (`capsules.page_csp()`) and the `Referer`-based `_scope_denied()` check; `/api/*` returns 403 for capsule referers. Keep both when changing `/capsules/*` (asserted in `packaging/verify-backend.sh`). Contract: [`docs/capsules.md`](docs/capsules.md).

## Data root

Everything lives in `~/.ihub` (settings, state, plugins, logs, default `capsules/`) — one folder to back
up or carry to another machine. It is only ever changed through `config_dir()` on both sides
(`tauri/src/config.rs` and `ihub/server/adapters/settings.py`, which must keep the same fallbacks:
`IHUB_SETTINGS_FILE` > `IHUB_CONFIG_DIR` > `~/.ihub`). There is deliberately **no migration** of the
old `~/.config/yhub` root (no users to carry), and the env overrides must keep bypassing any default
so tests never touch the real home.

## Config keys: decide ownership first

Both entry points write `~/.ihub/settings.json` through `/api/settings`: the desktop settings page and the web settings page (`/?view=settings`).

- **Shell-owned** (needed at startup): `version` / `hotkeys.*` / `tray.*` → change `tauri/src/config.rs` **and** `ihub/server/adapters/settings.py`, then run `./tauri/scripts/verify-settings-parity.sh` and `cd tauri && cargo test config::`.
- **Backend-owned**: everything else → change `settings.py` only (`defaults` / `known_keys` / validation); the shell's save merges only its own keys and preserves the rest.

Catalog in [`docs/config.md`](docs/config.md). Always go through `settings.py`.

## Acceptance (don't just run the build)

```bash
uv run ihub gui --no-open &      # backend for the checks below
cd web && npm run build          # type check + build
make verify-icons                # 声明处的图标名都画得出来（静默回落成通用插件图在这里拦）
cd web && npm run smoke          # headless Chrome end-to-end (asserts read <main> only)
cd web && node verify-cli.mjs    # MCP tools/list + CLI --json ≡ HTTP body
cd web && node verify-api-origin.mjs   # no relative /api calls (desktop origin ≠ backend → "HTTP 200")
cd web && node verify-panel-isolation.mjs   # a panel reaches its own routes only (isolation + rollback)
cd web && node verify-plugin-hotload.mjs    # 外部装入/停用插件 → 后端工具表 + 侧栏自己跟上（自起测试后端）
cd web && node verify-bento-grid.mjs && node verify-bento-qa.mjs && node verify-contrast.mjs
cd web && node verify-settings-ui.mjs && node verify-edit-mode.mjs
cd web && node verify-tiddlywiki-save.mjs   # 随包 TiddlyWiki 自动保存（自起测试后端）
cd tauri && cargo build          # after changing tauri/ (build the frontend first)
./scripts/check-versions.sh
make verify-backend verify-plugins verify-settings
make wheel install-backend       # wheel, then the `ihub` the shell launches
make install verify-app          # /Applications/ihub.app, then installed-build e2e
```

New tools add 2–3 assertions to `web/smoke.mjs`.

## Hard constraints and pitfalls

- `~/.ihub/.env` holds secrets: values never appear in output, logs, docs or commits. The server listens on `127.0.0.1` only and has no authentication.
- The backend is **not** inside the `.app`: the shell tries "reuse 8790 → `IHUB_BACKEND_BIN` → PATH/`~/.local/bin/ihub` → `uv run ihub`". Python changes need `make install-backend` (it clears the uv cache first, otherwise the cached wheel is reused silently).
- Installing only via `make install` (`packaging/install-app.sh`); manual `rm -rf` + `ditto` skips archiving, signature verification and cleanup.
- Run tests with `IHUB_CONFIG_DIR` / `IHUB_SETTINGS_FILE` pointed at a temporary directory — never touch the real user config.
- `uv tool install .` re-resolves dependencies: `fastapi>=0.141.1` then picks 0.165.1, whose telemetry
  middleware raises on every request (`/api/health` → HTTP 500) and the App never becomes ready. Both
  install paths (`make install-backend`, `packaging/install-app.sh`) therefore pass
  `--constraints` built from `uv.lock`; keep that when touching those recipes.
- Port 8790 is hardcoded in four places (CSP / `SECURITY_CSP` / `FALLBACK_BASE_URL` / `DEFAULT_PORT`); another backend holding 8790 hijacks both the UI and the shell.
- Scripts that launch the App share `/tmp/ihub-app-test.lock`: never bypass it or run them concurrently. macOS has no `timeout`; don't add it to scripts.
- Never add a `plugins` block to `tauri.conf.json` (it panics at startup). Keep the single top-level Python package `ihub/`.

## Docs index

[`docs/architecture.md`](docs/architecture.md) · [`docs/plugin-trust.md`](docs/plugin-trust.md) · [`api-contract.md`](api-contract.md) · [`docs/config.md`](docs/config.md) · [`docs/plugins.md`](docs/plugins.md) · [`docs/capsules.md`](docs/capsules.md) · [`docs/gui-development.md`](docs/gui-development.md) · [`docs/i18n.md`](docs/i18n.md) · [`docs/packaging.md`](docs/packaging.md) · [`docs/roadmap.md`](docs/roadmap.md) · [`THIRD-PARTY.md`](THIRD-PARTY.md)
