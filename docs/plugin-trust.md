# Plugin trust: what a card, a panel and a capsule may do

ihub runs third-party code in three places, and they are **not** equally privileged. This page is the
contract. When a feature needs a new place for plugin code to run, it lands in one of these tiers — never
between them.

| Tier | What runs | Can call | Boundary |
| --- | --- | --- | --- |
| **Card** (wall cell) | Nothing. `summary` / `blocks` / `detail` are data, rendered by the host | — | none needed: no code runs |
| **Embedded card** | A self-contained HTML fragment (`ok(..., embed={html})`) | **no HTTP at all** (the host pushes the fetched result over `postMessage`) | `sandbox="allow-scripts"` without `allow-same-origin` |
| **Panel** (tool screen) | Arbitrary HTML + JS, shipped in `panel/` | **only its own plugin's routes** + a read-only shared allowlist | its own origin (`<id>.plugins.localhost`) + CSP + server-side route gate |
| **Capsule** (single-file app) | Arbitrary HTML + JS | nothing of the host API; its own folder | its own origin + referer scope |
| **Plugin Python** | `plugin.py` in the host process | everything the process can do | the install decision — `trust: full` |

The rule behind it: **the narrowest tier that can express the thing.** A panel that only draws a number
does not need `/api/memos`; a card that only prints a number does not need to run JavaScript.

## Panels are isolated by origin

A panel used to be served from the host origin, so its `fetch('/api/...')` was a *same-origin* request:
it could read every other plugin's configuration, `settings.json` and the plugin manager (`plugin-install`
is a path to loading arbitrary code). A path-level prefix cannot fix that — the same script can simply
call the real path. A browser only enforces origin boundaries, so the panel gets one:

```
http://<plugin-id>.plugins.localhost:<port>/api/plugins/<plugin-id>/panel
```

`*.localhost` resolves to the loopback by RFC 6761 (macOS, Windows, Linux) — no hosts file, no DNS.

On that host the server answers **only**:

* `GET /api/plugins/<id>/panel` — the panel file itself;
* the routes the plugin declares in `faces.routes` (method included, `{param}` matches one segment);
* `GET /api/settings` — **stubbed**: only `ui_language`, never another plugin's configuration (the
  panels follow the UI language and nothing else); `GET /api/health` — read-only;
* `HEAD` wherever `GET` is allowed.

Everything else is `403` with a message that names the path. Cross-origin writes are refused as well: a
write whose `Origin` is a panel origin must arrive at **that** origin (a "simple" cross-origin POST would
otherwise fire its side effect even though the response is unreadable).

Two layers, the same shape as capsules: a CSP (`connect-src 'self'`, no remote scripts, no remote
`connect-src`) and the server-side gate. Both have to fail before the boundary is broken.

### What this means for a panel author

* Keep using relative calls to **your own** routes — `fetch('/api/<your-plugin>/...')` keeps working,
  unchanged.
* You cannot read another plugin's data, `settings` writes, the plugin manager or capsules. If you need
  something the host owns, add a route to your plugin that provides it.
* No external `fetch`/CDN from a panel: `connect-src 'self'`, `script-src 'self' 'unsafe-inline'`. A
  panel that needs remote data gets it through its plugin (the backend has no such restriction).
* Deep links (`panel/index.html?q=…`) still work — the query string is the panel's own business.

### Switch and rollback

`settings.json: panel_isolation`

| Value | Behaviour |
| --- | --- |
| `"subdomain"` (default) | isolated origin, the boundary above; `/api/tools` hands out the absolute panel URL |
| `"off"` | legacy: panel served on the host origin with the host's privileges |

`"off"` exists for a panel that legitimately needs a host-level route, and to keep pre-isolation
behaviour testable. Flip it with `ihub settings set panel_isolation off` (or the settings page) — no
restart is needed, the next request sees it.

The app may frame a panel origin: `SECURITY_CSP` / `tauri.conf.json` carry
`frame-src 'self' http://*.localhost:* http://127.0.0.1:8790`.

### The panel origin must answer on IPv6 loopback

`<id>.plugins.localhost` resolves to **two** loopback addresses on macOS — `::1` and `127.0.0.1`.
Chromium (and curl) fall back from `::1` to IPv4 when the first attempt is refused; **WebKit does
not**, and that is the engine of the desktop shell (WKWebView) and of Safari. A GUI listening on IPv4
loopback only therefore served panels to every browser and to none of them in the app: the iframe's
request never left the webview, so the backend log held no `/api/plugins/<id>/panel` line at all while
the same URL worked in Chrome. It was never the CSP (`frame-src` above already allowed the origin) and
never ATS.

`ihub gui` starts a byte relay on `::1:<port>` → `127.0.0.1:<port>` (`ihub/server/_loopback6.py`)
for exactly this reason. It binds `::1` only — never `::` — so "loopback, nothing else" still holds, and
it forwards the `Host` header untouched, so the gate above and `_panel_scope` still authorise every
request. A second uvicorn would run the lifespan twice (scheduler, probes, registry hook); a relay
carries bytes.

When a panel cannot be reached the workbench says so instead of showing an empty box: a reachability
probe runs next to the frame, and a failed one adds a banner with the URL, the reason and a retry. The
banner is **advisory** — the iframe is always mounted, because a probe travels through the engine's own
fetch stack and a false negative must not hide a panel that works.

Two more things bit the *packaged* app specifically, and both are pinned now:

* **Mixed content.** The shell used to load the UI from the bundled assets, whose origin is
  `tauri://localhost` — a secure context. WebKit blocks every `http://` subresource of it, and only
  loopback **IPs** are exempt; `*.localhost` is not (Chromium follows the spec and allows it, which is
  why the same panel worked in a browser). The window now loads the UI from the backend
  (`http://127.0.0.1:<port>/`), so the shell and the browser see the same rules. The bundled assets stay
  as the boot document, which is also the honest "backend is not up" screen.
* **App Transport Security.** A packaged app has an `Info.plist`, so ATS applies: cleartext HTTP to a
  *hostname* is refused with a bare "Load failed" while `127.0.0.1` sails through — a bare binary running
  the same page is unaffected, which is why this only ever reproduced in the installed app.
  `tauri/Info.plist` therefore carries an `NSExceptionDomains` entry for `localhost` with
  `NSIncludesSubdomains` (covers `<id>.plugins.localhost` and capsule subdomains) plus
  `NSAllowsLocalNetworking`; `packaging/install-app.sh` asserts the key survives packaging.

## Embedded cards

A producer can hand a card its own HTML instead of numbers:

```python
from ihub.plugin_api import ok

CARD = """<!doctype html><meta charset="utf-8">
<style>body{margin:0;font:12px system-ui}</style>
<div id="t">…</div>
<script>
  addEventListener('message', (e) => {
    const m = e.data
    if (m?.type !== 'ihub:cell') return
    document.getElementById('t').textContent = m.cell.summary   // + m.theme, m.cell.blocks
  })
</script>"""

def fetch_cards(specs):
    return {s["id"]: ok("24°C 多云", blocks=[{"label": "气温", "value": "24°C"}],
                        embed={"html": CARD, "height": 160,
                               "data": {"temp": 24, "hours": [21, 22, 23, 24]}}) for s in specs}
```

What the host does with it (`components/EmbedCard.tsx`):

* renders it in an `<iframe srcdoc sandbox="allow-scripts">` — **no `allow-same-origin`**, so the document
  has an opaque origin: it cannot read `/api/*` (the inherited `connect-src 'self'` matches nothing for
  it), cannot touch the parent document, and cannot read cookies of the app origin;
* fetches the data the ordinary way (the plugin's own `fetch`, one code path with CLI and MCP) and pushes
  the finished cell over `postMessage` as `{type: "ihub:cell", cell, theme}` on load and on every update;
* pushes `embed.data` alongside the cell — the structured payload (a series, rows) the card draws from,
  so a card never needs its own HTTP client; the HTML is capped at 64 KiB, `data` at 32 KiB, and
  `height` at 80–800 px. **Size belongs to the card, not the HTML**: leave
  `height` out and the frame fills the card body — use `span` (`md`/`lg`/`full`) to make it bigger.

An embedded card is a *display surface with a script tag*, not an app: no network, no host API, no
state beyond what the host pushes. If a card needs more than that, it is a panel — or a capability with
a route, not a card.

## What is deliberately *not* here

* **Cards with code.** A card is a display surface. If a card ever needs its own rendering, it goes
  through the *embedded card* tier: sandboxed, `connect-src 'none'`, data pushed by the host. Giving a
  card the panel's privileges would multiply the panel's exposure by the number of cards on the wall
  (the wall is the always-open screen) and would read the parent document.
* **A path-prefix-only "scope".** `/api/plugins/<id>/rpc/*` looks tidier but is not a boundary: a
  same-origin script can call the real path.

## Where to go next

| Work | Why | Cost |
| --- | --- | --- |
| Host-injected panel context (`lang`, `theme`) | drop the `GET /api/settings` from the shared allowlist | one route, five panels |
| Install confirmation outside the page | `plugin-install` from a page is a JS → code-execution path | a desktop/CLI approval step |
| Plugin Python sandbox (subprocess + IPC behind `plugin_api`) | only worth it if strangers' plugins become installable | the whole runtime |
