# Authoring ihub Tools & Capsules for AI Agents

Compact, single-page contract for LLMs and developers building personal micro-tools on `ihub`.

---

## 1. Choose the Right Form

| Need | Build | Where it lives |
| :--- | :--- | :--- |
| Interactive single-page UI with local JSON persistence (notes, timers, calculators, trackers) | **HTML Capsule** | `~/.ihub/capsules/<id>/index.html` |
| Backend logic (local files, HTTP scraping, DB, CLI, wall tiles, clipboard context) | **External Plugin** | `~/.ihub/plugins/<id>/` (or anywhere + `ihub plugin link <dir>`) |

Quick scaffolding:
```bash
ihub capsule new --title "My Tool" my-tool
ihub plugin init --lang go my-plugin     # or --lang py
ihub plugin link ./my-plugin
```

---

## 2. Single-File HTML Capsule Contract

Drop any `.html` file or `<id>/index.html` into `~/.ihub/capsules/`. Zero manifest required.
For a capsule name that follows the active UI language, add localized title meta tags (the best matching one wins over `<title>`):
`<meta name="ihub-capsule-title" lang="en" content="My Tool">` and `<meta name="ihub-capsule-title" lang="zh-CN" content="我的工具">`. Descriptions follow the same pattern with `ihub-capsule-description`.

Include the host kit for theme sync + ETag-safe atomic persistence (`./data/state.json` with automatic `.bak` recovery):

```html
<script src="/__ihub/capsule-kit.js"></script>
<script>
  const state = await window.ihubCapsule.state.load({ items: [] })
  state.items.push('hello')
  await window.ihubCapsule.state.save(state)   // PUT ./data/state.json with If-Match ETag
  await window.ihubCapsule.copy('copied text')
</script>
```

**Security & storage rules (enforced by host)**:
- Strict CSP (`connect-src 'self'`; external APIs require explicit user opt-in in `ihub.yaml` → `capsules.connect_hosts`).
- Capsules NEVER have access to host `/api/*` endpoints (`403 Forbidden`).
- **Storage modes**:
  - `data` (default, `<meta name="ihub-capsule-storage" content="data">`): persist state under `./data/*.json`; client `PUT` to `.html` is blocked (`403`), and the HTML program can be upgraded safely anytime (`ihub capsule upgrade <id> <new.html>` or Settings UI) without touching `data/`.
  - `self-contained` (`<meta name="ihub-capsule-storage" content="self-contained">`, or auto-detected TiddlyWiki): allowed to `PUT` its own `.html` file, and **locked** (`409 Conflict`) against direct overwrite upgrades to protect embedded user data.
- Use CSS custom properties `--ink-0`, `--ink-1`, `--ink-2`, `--ink-text`, `--ink-text-2`, `--ink-line` so your capsule matches every ihub light/dark skin automatically.

---

## 3. External Plugin Contract (`manifest.json`)

External plugins are **language-agnostic** and **zero-resident by default** (spawned on demand, reaped after `idle_timeout_seconds`).

```json
{
  "id": "mytool",
  "version": "0.1.0",
  "name": { "en": "My Tool", "zh-CN": "我的工具" },
  "description": { "en": "Short description", "zh-CN": "简短说明" },
  "icon": "plugin",
  "command": ["./mytool"],
  "transport": "auto",
  "panel": "panel",
  "idle_timeout_seconds": 120,
  "launcher": {
    "quick_panel": "panel/quick.html",
    "accepts": ["text", "url", "json", "color", "code", "image"]
  },
  "cli": {
    "command": "mytool",
    "help": { "en": "Query items", "zh-CN": "查询条目" },
    "method": "GET",
    "path": "/api/query",
    "render": "list-detail",
    "params": [
      { "name": "q", "positional": true, "nargs": "*", "join": " ", "default": [] }
    ]
  }
}
```

### Runtime Handshake & Storage
- **Unix**: Listen on Unix Domain Socket `IHUB_SOCKET` (`0600`).
- **Windows / TCP**: Listen on `127.0.0.1:0` and print one JSON line `{"port": <n>}\n` to stdout.
- **Auth**: Verify `X-IHub-Token` header equals `IHUB_TOKEN` (constant-time compare).
- **Health**: Expose `GET /health` → `{"ok": true}`.
- **Persistence**: Write ONLY inside `IHUB_DATA_DIR` (`~/.ihub/data/<id>/`) and `IHUB_CACHE_DIR` (`~/.ihub/cache/<id>/`).

### Declarative Launcher Views (`cli.render`)
Terminal `ihub <cmd>` always prints human text (or raw JSON with `--json`). In the Launcher UI, set `render` to avoid writing custom frontend HTML:
- `"list"`: `{ items: [{ title, subtitle?, badge?, copy?, url? }] }`
- `"list-detail"`: Left list + right preview pane; items add `detail` (light Markdown) and/or `fields: [{ label, value }]`, `image`, `swatch`.
- `"grid"`: 4-column visual card grid using `swatch` (CSS color) or `image` (safe `http(s)`, `/...`, or raster `data:image/`).

### Quick Panel Stage Bridge (`launcher.quick_panel`)
Loaded inside Launcher with `?surface=launcher&q=...`:
- **Receive**: `ihub:init`, `ihub:theme`, `ihub:query-change`, `ihub:command-submit`, `ihub:nav`.
- **Send**: `ihub:ready`, `ihub:back`, `ihub:close`, `ihub:open-full`, `ihub:copy` `{text}`, `ihub:paste` `{text, auto_paste}`.

### Context Suggestions (`launcher.accepts`)
Declare `launcher.accepts` (`text`, `url`, `json`, `color`, `code`, `image`) so recent clipboard entries and Launcher Action Sheet (`⌘K`) automatically offer one-key routing into your plugin.

---

## 4. External Agent Discovery (Zero-MCP)

Any external AI agent or script can discover and invoke all installed `ihub` plugins via standard CLI:

```bash
ihub commands --schema          # JSON Schema (draft-2020-12) catalog
ihub <cmd> [args...] --json     # Structured JSON execution (reuses live host)
```
