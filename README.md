English | [简体中文](README.zh-CN.md)

# ihub

A lightweight, low-memory, local-first personal desktop launcher, information wall, single-file HTML capsule container, and language-agnostic plugin gateway — written in **Go + Wails v3**.

## Highlights

- **Single Go Core, Desktop & Headless Server**: One codebase compiles to a native macOS/Windows/Linux desktop app (`CGO_ENABLED=0 -tags purego`) and an ~11 MB static headless server (`-tags server`) for Docker / self-hosted Web access.
- **Low-Memory Hybrid WebView Lifecycle (~26–36 MiB Idle)**:
  - **Resident Layer (0 WebView)**: System tray, global hotkey (`Option+Shift+Space` / configurable), local HTTP API, and zero resident plugin processes.
  - **Launcher Panel (`NSPanel` WebView)**: Non-activating floating launcher with full CJK IME & rich preview; hides on `Esc`/blur for 0 ms repeat opens and automatically destroys itself after an idle timeout.
  - **Information Wall (On-Demand WebView)**: Destroyed immediately on close and recreated on demand with `localStorage` instant-paint caching.
- **Language-Agnostic On-Demand Plugin Gateway**:
  - Plugins live in `~/.ihub/plugins/<id>/` (`manifest.json`, optional executable in any language, optional static `panel/`).
  - Unified **HTTP/1.1 (+ SSE)** over **Unix Domain Sockets (`0600`)** on Unix or **`127.0.0.1:0` + stdout JSON handshake** on Windows, authenticated with a per-launch random `X-IHub-Token`.
  - **Zero resident processes by default**: spawned on demand, reaped when idle, with SWR (`cache_ttl`) and optional `background_interval` wakeups.
  - **Strict security**: panels isolated on `<id>.plugins.localhost` with strict CSP; plugin install/remove and settings writes require a management token plus same-origin checks and explicit confirmation.
- **Built-in Lightweight Clipboard**: Local JSON index + PNG store, smart type detection, deduplication, pinning, search, and privacy-filtered macOS pasteboard monitoring.
- **File-over-App Data Layout (`~/.ihub/`)**: Human-edited `ihub.yaml` separated from machine state, per-plugin `data/` and `cache/`, and ETag-protected atomic writes.
- **Bilingual (`en` / `zh-CN`)**: First-class English and Simplified Chinese support across CLI, API, UI, and plugin manifests.

## Architecture

```text
internal/
├── config/      ~/.ihub paths, YAML config (comment-preserving), .env
├── i18n/        Bilingual (en / zh-CN) catalogs
├── wall/        Wall layout storage and ETag conflict checks
├── capsule/     Capsule hosting + atomic data R/W
├── cards/       Wall service/link card store and fetchers
├── clipboard/   Clipboard store + macOS pasteboard watcher
├── plugin/      Plugin manager: discovery, UDS/TCP proxy, SWR tiles, idle/busy lease, dual-mode & Release install
├── plugkit/     Standalone plugin server bootstrap (auth, UDS/TCP, shutdown)
├── launcher/    Desktop runtime (Wails v3 / purego) and tray
└── server/      Unified net/http handler for desktop and headless server
web/             Embedded React Web UI (wall, launcher, panels, settings)
examples/        Minimal pure-Go reference plugin
```

## Quick Start

```bash
# Run all unit tests
make test

# Build headless server / CLI binary (macOS or current OS)
make build-server
./bin/ihub health
./bin/ihub serve --port 8790

# Manage built-in clipboard history via CLI
./bin/ihub clipboard add "https://wails.io"
./bin/ihub clipboard list --json

# Build and link the pure-Go reference plugin
CGO_ENABLED=0 go build -o examples/plugins/hello-world/hello-world ./examples/plugins/hello-world
./bin/ihub plugin link ./examples/plugins/hello-world
./bin/ihub plugin list
./bin/ihub hello Alice            # Plugin CLI (`cli` in manifest.json), also available in the Launcher

# Build desktop app (zero-cgo purego on macOS)
make package-macos
open bin/ihub.app

# Cross-compile static Linux amd64 binary for Docker / home servers
make build-linux
```

## Plugin CLI Commands (`manifest.json` → `cli`)

Plugins declare terminal + Launcher CLI commands in `manifest.json` (no host code changes). Each leaf maps to one of **that plugin's own HTTP routes**, so terminal `ihub <cmd>` and the Launcher (`POST /api/commands/run`) share the exact same argv parser and backend handler:

```json
{
  "cli": {
    "command": "zdic",
    "help": { "en": "Look up on Zdic", "zh-CN": "在汉典查字词" },
    "method": "GET",
    "path": "/api/zdic",
    "params": [
      { "name": "words", "key": "q", "positional": true, "nargs": "*", "join": " ", "help": "Word to look up" },
      { "name": "traditional", "short": "t", "type": "bool", "default": false, "help": "Traditional form" }
    ]
  }
}
```

- **Face or `subcommands`**: declare `method`/`path`/`params` directly, or `subcommands: [{"name", "help", "method", "path", "params", "implicit", "interactive", "format", "timeout_seconds"}]`. With `implicit: true` on one subcommand, `ihub memos 今天` runs `memos new 今天`. `interactive: true` leaves are refused in the Launcher.
- **Params**: `type` (`str` default, `int`, `float`, `bool` switch), `positional`, `nargs` (`?`/`*`/`+`), `choices`, `short`, `default`, `required` (defaults to true for positionals other than `?` when `default` is omitted), `help` (string or `{en, zh-CN}`), `in` (`query` | `body` | `path`), `key` (HTTP field name override), `join` (separator to join multi-value positionals into one string). Path `{name}` placeholders automatically bind to the positional/param named `name`; other params default to `query` for GET/HEAD/DELETE and JSON `body` for POST/PUT/PATCH.
- **Output** (same `result.text` in terminal and Launcher; `--json` always equals the HTTP body): human text is picked in order from ① plugin `text` field in the JSON response (`text_field` overrides its path, `"-"` disables it) → ② `format` Go `text/template` (simple `{{field}}`/`{{a.b}}` shorthands plus `range`/`if` and helpers `get`, `join`, `trunc`, `default`, `json`, `bytesH`, `first`) → ③ built-in smart pretty view (key/value pairs, numbered string lists, compact item summaries, noise keys omitted). Argument errors exit `2`; plugin failures exit `1` and lift `error`/`hint`. The Launcher result card offers JSON/text toggle, copy, and open-link actions.
- **Running host reuse**: `ihub`/`serve` records `run/host.json` (`0600`); terminal plugin commands execute inside that live host when reachable (verified by `/api/health` PID + `config_root`) so stateful plugins like `rclone` stay in their running process, and fall back to a local on-demand Manager (with isolated per-PID sockets) when no host is running.
- **API**: `GET /api/commands` publishes the localized catalog. `POST /api/commands/run` requires the management token and origin checks; returns `{ok: true, result}` (even for non-zero exits) and HTTP 400 `{ok: false, error, hint}` for unknown/interactive commands or invalid request shapes.
- **Built-ins**: `links`, `services` (`list`/`probe`), `rss` (`list`/`items`/`refresh`) and `vitals` ship CLI declarations out of the box. `cli.command` may not shadow host commands (`plugin`, `serve`, etc.).

## Configuration Layout (`~/.ihub/`)

```text
~/.ihub/
├── ihub.yaml          # Single human-edited config (preserves YAML comments)
├── .env               # Secrets (0600, excluded from dotfiles/Git)
├── state/             # High-frequency state (layout.json, etc.)
├── data/<plugin-id>/  # Per-plugin persistent data (IHUB_DATA_DIR)
├── cache/             # Disposable caches (SWR tiles, favicons, logs)
├── plugins/           # Installed or linked plugin directories
├── capsules/          # Single-file HTML apps (scanned verbatim)
└── run/               # Ephemeral UDS sockets and host discovery (0600)
```

## Documentation

- [简体中文说明](README.zh-CN.md)
- [Engineering Handbook (`AGENTS.md`)](AGENTS.md)
- [Contributing (`CONTRIBUTING.md`)](CONTRIBUTING.md)
- [Security Policy (`SECURITY.md`)](SECURITY.md)

## License

[MIT](LICENSE)
