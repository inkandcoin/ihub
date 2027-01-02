# AGENTS.md — ihub

Engineering handbook for contributors and coding agents working on `ihub` (Go + Wails v3).

## Core Principles

1. **Lean Go core & plugin-first scope**:
   - Keep `internal/` packages small, idiomatic, and dependency-light.
   - Do **not** add MCP servers, generic cron schedulers, Python/Node runtimes, account/cloud sync, or heavy OS-coupled launcher features (window tiling, calendars, commercial SaaS integrations) to the core — those belong in external plugins.
   - Prefer declarative `manifest.json` contracts (`cli`, `launcher`, `tiles`) over hardcoding per-plugin logic in the host. External plugins MUST stay zero-resident by default (spawned on demand, reaped when idle).
2. **Unified HTTP surface**: Desktop (`-tags purego`) and headless Server Build (`-tags server`) share the exact same `internal/server` `http.Handler`.
3. **File-over-App & clean `~/.ihub/` layout**:
   - Config root override order: `IHUB_CONFIG_DIR` > `~/.ihub`.
   - Tests MUST ALWAYS set `IHUB_CONFIG_DIR` to `t.TempDir()` and never touch `~/.ihub`.
   - Human-edited config (settings, wall layout intent, hotkey/shortcut bindings) lives in `ihub.yaml` and MUST be mutated via `gopkg.in/yaml.v3` `yaml.Node` to preserve comments and key order.
   - Machine-written state (frecency, command history, window geometry, clipboard index, management token) lives in `state/` — never mixed into `ihub.yaml`.
   - Top-level `~/.ihub/` contains only `ihub.yaml` and `.env` as loose files (everything else lives in `state/`, `data/<id>/`, `cache/`, `plugins/`, `capsules/`, or `run/`).
   - Plugins MUST write only to `IHUB_DATA_DIR` (`data/<id>/`) and `IHUB_CACHE_DIR` (`cache/<id>/`).
4. **Low-memory WebView discipline**:
   - Idle desktop app MUST stay zero-WebView (~26–36 MiB `phys_footprint`).
   - Launcher `NSPanel` WebView hides on blur/Esc for instant repeat open and destroys after `launcher.idle_destroy_seconds`.
   - All other on-demand WebViews (Wall, floating widget/pop-out windows) MUST destroy immediately on close.
5. **Security boundaries**:
   - `/api/*` MUST reject cross-origin and untrusted-code requests: `Origin` (when present) MUST exactly match the request host, `Sec-Fetch-Site` (when present) MUST be `same-origin` or `none`, and `Referer` from `/capsules/`, `/plugins/`, or `*.ihub.localhost` MUST be rejected (`403 Forbidden`).
   - Capsule and plugin panel HTML MUST be served with strict CSP (`connect-src 'self'` by default, plus explicit user-configured `capsules.connect_hosts` for capsules only). Plugin-contributed responses proxied under main-origin `/api/` MUST carry `X-Content-Type-Options: nosniff`, and any HTML returned there MUST carry a `sandbox; default-src 'none'` CSP so third-party code never shares the host origin.
   - Host ↔ `quick_panel` iframe `postMessage` MUST verify both `event.source` and exact `event.origin`, allow whitelisted action types only, and never trust iframe-supplied navigation URLs (e.g. `ihub:open-full` opens only the plugin's registered panel URL).
   - Capsule writes (`PUT`) use `If-Match` ETag conflict detection (`412 Precondition Failed`), atomic temp-file + `rename`, and keep 1 `.bak` recovery copy.
   - Host management-level writes and command execution (plugin install/remove/enable, `plugin_runtime`, `PUT /api/settings`, `POST /api/commands/run`) MUST require the management token (`X-IHub-Management-Token` or `Authorization: Bearer`, stored at `state/management_token` with `0600` perms, CLI `ihub auth token`) — accepted from CLI, native desktop actions, OR authenticated Web UI (with explicit user confirmation + `confirmed: true` for install/remove).
   - Automatic token bootstrap (`GET /api/auth/bootstrap`) is loopback-only and origin-checked; remote clients (e.g. phone browser) must pair by entering the management token once.
6. **UI & interaction invariants**:
   - **Esc ownership**: native `HideOnEscape` stays disabled on the launcher panel; hierarchical Esc is owned by launcher JS (panel → top bar → clear arg → exit stage → clear query → hide).
   - **CJK IME safety**: never submit commands, hijack Enter/Esc, or dispatch `quick_panel` updates while `isComposing` is active.
   - **Workbench shell**: keep the slim 38px top switcher bar with no left host sidebar and no host-imposed width cap on plugin canvases.
7. **Bilingual parity (`en` / `zh-CN`)**: Every user-visible string in CLI, API errors, UI, and documentation supports both English and Simplified Chinese.
8. **Verification**: Before finishing Go changes, run `make test` and `make vet` (validates both `-tags purego` and `-tags server`). Before finishing `web/` changes, run `cd web && npm run build` (and any frontend tests).
9. **Commits**: Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`, `chore: ...`).
