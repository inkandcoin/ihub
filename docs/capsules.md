# Capsules in the library (`/capsules/<path>`)

> `settings.json: capsules_dir` points at a directory in your library, and **every `.html` / `.htm` in it is a capsule** — drop one in and it appears, delete it and it disappears. No id, no allowlist: the file is the only truth about what exists.
>
> **Import is an optional front door, not a gate** (2026-11): `POST /api/capsules/import` copies one file into that same directory (creating it on first use, so nothing has to be configured first), and `POST /api/capsules/meta` stores a *declared* name / icon / description / order in `capsules.json`. The overlay only decorates what the scan found — the manifest can never add, hide or resurrect a capsule.

This is the **hosting contract**. Implementation: `ihub/server/adapters/capsules.py` (a capability-only module: it declares `ROUTES` and takes no launcher entry). Config keys are owned by `ihub/server/adapters/settings.py`; see [config.md](config.md).

## 0. Bundled capsules

The system layer ships a small starter set: `hello` (built from `capsule-src/hello/`) and **TiddlyWiki**. TiddlyWiki's single-file HTML is **downloaded from the official site at build time** (`scripts/build-capsules.sh` → `https://tiddlywiki.com/empty.html`, the latest released empty wiki), so packaging always picks up the current release. Vendoring is a data table, not a code path: `vendored_capsules()` lists `name|url` lines and any extra official single-file app is one more line (its URL can be overridden with `IHUB_CAPSULE_URL_<NAME>`, e.g. `IHUB_CAPSULE_URL_TIDDLYWIKI`). An offline build reuses the previous `capsules/tiddlywiki.html` and says so loudly; with no artifact at all the build fails. The save path is the reason the copy-on-write rule in §1 exists: the shipped file is read-only, but editing the bundled wiki still persists (see §3).

## 1. Layers and config keys

| Layer | Location | Writable |
| --- | --- | --- |
| user | `capsules_dir` (`~/…` expanded) | yes — PUT / DELETE / sandbox files land here |
| system | bundled `capsules/` (repo root; `ihub/_data/capsules` in the wheel; `IHUB_SYSTEM_CAPSULES_DIR` overrides) | no — its first save is copied into the user layer (copy-on-write, below) |

* The same relative path resolves **user first**; the system-layer file is shadowed, so upgrades never overwrite user edits.
* A `PUT` on a system-layer entry is **copy-on-write**: the bytes are written to the user layer under the same relative path (creating parent directories, auto-creating `~/ihub/capsules` when unset), and from then on the user copy is what the URL resolves to. The shipped file is never modified, so upgrading the software replaces the built-in original without touching the user's edits. The rule is layer-based, not capsule-specific: it applies to every bundled `.html`/`.htm` (loose file or directory capsule) with no name checks. Data files follow the same split: a shipped default keeps being read until the user writes that file, and writes/deletes always target the user layer. Sandbox data already behaves this way (writes always land in the user layer; reads prefer user data, then the shipped default). The save only fails with **403** when the user layer cannot be created (permissions).
* **Zero configuration (2026-11)**: `capsules_dir = ""` means the default location `<config root>/capsules`, and it is created on the first import or save. `/capsules/*` then serves that user layer plus the built-in one; there is nothing to set up before using capsules. `capsules_dir` is only an *override*; turning the user layer off is the separate `capsules_enabled: false` switch (built-in samples only). The default path is never written into `settings.json`, so moving the data root carries the library along.
* `GET /api/capsules` reports the guide state via `configured` / `problem` (`disabled` / `missing` / `not_dir` / `unwritable` / `null`) plus `capsules_enabled`, `capsules_dir_exists`, `using_default`, `default_capsules_dir` (and `recommended_dir`, kept as an alias of the default). A default location that does not exist yet is **not** a problem — the next write creates it. `POST /api/capsules/ensure` with `{path?}` mkdirs and turns the layer on: no `path` prepares the default location and clears any override, a `path` becomes the explicit override.
* Listing items: `relpath` / `name` / `path` / `url_path` / `url` / `bytes` / `mtime` / `source` / `writable` / `enabled` / `title` / `icon` / `description` / `meta`, alongside `capsule_roots`, `max_capsules` (200), `max_bytes` (32 MiB), `stale_metadata`. `POST /api/capsules/toggle` writes `capsules_disabled` (entries match `layer:relpath`, `relpath`, the top-level directory, or the bare name).
* `POST /api/capsules/import` (`{path}` from the desktop picker, `{filename, content}` or `{filename, content_base64}` from a browser, optional `replace` / `meta`) writes **one file** into the user library and returns `{relpath, path, capsules_dir, bytes, replaced, unchanged?, capsule}`. `POST /api/capsules/meta` declares `title` / `icon` / `description` / `order` for one relpath (`null` clears a field, `{"reset": true}` the entry) and prunes orphans. `POST /api/capsules/delete` (`{relpath, remove_data?}`) removes a **user-layer** capsule; a bundled one is refused with a hint to disable it instead.

## 1b. Writing capsules from an agent

The library is the artifact surface: a single-file page an agent writes is a page you can open, keep
and iterate on — no build step, no registration. Three MCP tools (`ihub mcp`) cover the loop:
`capsule_write` (page + declared title/icon/description/order → returns the URL), `capsule_list`,
`capsule_read` (read one back before rewriting). They are declared as `MCP_TOOLS` by this
**capability-style module** (`capsules.py` owns routes and no launcher entry; the tools call the same
functions the routes call), so nothing is duplicated.

`replace: true` rewrites the same file and keeps the version it replaced under
`<capsules_dir>/.history/<name>/<timestamp>.html` — the scan and the URL space both ignore dot-leading
directories, so a backup can never become a capsule of its own (20 versions kept). Without `replace`, an
existing name becomes `name-2.html`.

[`skills/capsule/SKILL.md`](../skills/capsule/SKILL.md) is the agent-facing contract: what a page may
do (https CDNs, its own `./data/` folder, no `/api/*`, no dashboard access), what it may not, and the
recipes. Install it where your agent looks for skills (`cp -R skills/capsule ~/.agents/skills/`).

## 2. Address resolution and short URLs

`_resolve_in()` is pure resolution (no config reads); **the first existing candidate wins**:

| Requested | Tried in order |
| --- | --- |
| `/capsules/pinyin` | `pinyin.html` → `pinyin.htm` → `pinyin/index.html` → `pinyin/pinyin.html` |
| `/capsules/pinyin/` | `pinyin/index.html` → `pinyin/pinyin.html` |
| `/capsules/a/b.html` | verbatim (an explicit path always works) |

Short addresses come from `_url_path()` and are **re-resolved before being emitted** (falling back to the explicit path):

* `<dir>/index.html` → `<dir>/` — the trailing slash is **required**
* `<dir>/<dir>.html` → `<dir>`
* `a/b.html` → `a/b`; a top-level `index.html` has no shorter form

The slash is not cosmetic: a relative `./data/` resolves against the current URL, so `…/capsules/chat` would drift to `…/capsules/data`. GET/HEAD on a slashed-less directory short URL therefore **302**s to the slashed one. When two files compete for one short address, only the one that resolves back to itself keeps it (ties go to the first in listing order); the rest fall back to their explicit path. Renaming changes the URL; old references 404.

## 3. Methods

| Method | Semantics |
| --- | --- |
| `GET` | entry html verbatim (`text/html; charset=utf-8`, `no-store`, `ETag`, hosted-page CSP); with no entry, a sandbox data file (`Content-Type` from the suffix) |
| `HEAD` | same headers plus `Content-Length`, no body (the `ETag` probe) |
| `OPTIONS` | `200` + `DAV: 1`, `Allow: GET, HEAD, OPTIONS, PUT, DELETE`, `MS-Author-Via: DAV`; 404 when neither an entry nor a sandbox path resolves |
| `PUT` | entry: write back to the file that was served, **never create a new capsule** → `204` + new `ETag`; a **system-layer** entry is copied into the user layer first (copy-on-write, same relative path) and then written. Sandbox: create or overwrite, parents auto-created |
| `DELETE` | one sandbox data file **in the user layer** (`204`); a shipped default is never removed; the entry html is always `405` |

The rig exists because single-file capsules (TiddlyWiki's `put.js`) only enable saving when `OPTIONS` answers 2xx **with** a `DAV` header, then `HEAD`s for the `ETag` and sends `If-Match`; without the 412 two editors silently clobber each other.

`PUT` / `DELETE` gates: `If-Match` mismatch → **412** (body carries the current `ETag`; a missing `If-Match` and `*` are allowed) · body over 32 MiB → **413** · sandbox folder at 2000 files or a capsule over 512 MiB → **413** · non-local `Origin` → **403** · system-layer save with no writable user layer → **403** · nothing resolves → **404**. Writes are atomic (temp file + `os.replace`) and keep the original permission bits.

## 4. Sandbox (a folder per little app)

The sandbox root is **the first directory along the path that directly contains an entry html**; a loose top-level file has no sandbox (its directory is the capsules root).

```text
capsules/chat/index.html            entry — sandbox root capsules/chat/
capsules/chat/data/x.json           GET / HEAD / OPTIONS / PUT / DELETE all work
capsules/chat/.appdata/a.json       dot-dirs allowed after the first segment
capsules/pinyin.html                loose file: no sandbox
```

The path needs at least two segments; `.` / `..` are rejected anywhere and a dot-leading **first** segment is rejected. A `.html`/`.htm` written into a sandbox becomes a capsule, while other data files never appear in the listing. Data lives in the library, so it travels with its git.

## 5. Boundaries and isolation

* Entries are only `.html` / `.htm`; any dot-leading segment is rejected (`.git/config`, `.env`), and symlinks must resolve inside the root (otherwise they are neither listed nor fetchable).
* The loopback server has no auth, so writes rely on the middleware's Host gate (loopback / `*.localhost` only) plus an Origin allowlist (any `127.0.0.1` / `localhost` / `tauri` origin; a missing `Origin` is allowed for `curl` and the shell).
* **CSP** (`page_csp`, per capsule): `default-src 'none'`, the capsule's own `/capsules/<its path>` prefixes only (**never `'self'`**), `'unsafe-inline' 'unsafe-eval'`, `https:` for script/connect/img/font/media/**frame**, plus an explicit `host:port` allowlist for **`connect-src` only** (`capsules_connect_hosts`, emitted as `http://` / `ws://` / `wss://` per entry), `object-src` / `form-action` / `base-uri 'none'`. Sandbox data files get no CSP — except `.html` / `.htm` / `.xhtml` / `.svg` / `.xml`, which get the same page CSP so a capsule cannot write a page into its own folder and iframe around isolation.
  * `connect-src` carries that plain-`http` allowlist **on purpose** (2026-11): every local model server is plain http on loopback (Ollama `:11434`, LM Studio `:1234`, llama.cpp `:8080`) and a LAN model box is plain http on a private address, while browser chat clients reach both with `fetch`. Without it the `chat` capsule fails with `加载模型失败: Failed to fetch（…请检查 CORS）` — a hint pointing at the wrong layer, since the server's CORS was fine and the document's CSP was the blocker. `fetch` is the strictly weaker capability here: it cannot hand the user's window (and clicks / typing) to that service the way a frame can, which is exactly why `frame-src` still keeps `http:` out.
  * It is a **list of exact `host:port` entries, never a scheme or a wildcard port**: a CSP source list has no CIDR or port-range syntax, so "the LAN" cannot be expressed, and `http://127.0.0.1:*` (the first version of this fix) would have opened *every* loopback port to every capsule. One machine = one line, the port is mandatory, and a pasted URL is reduced to its host and port. Default: `["127.0.0.1:11434"]`. `settings.capsules_connect_hosts` is validated strictly on write (a bad entry rejects the whole write) and read leniently (a bad stored entry is dropped with a warning).
  * `frame-src` carries `https:` **on purpose** (2026-11): the policy already allows remote *code* (`script-src … https: 'unsafe-eval'`) and unlimited remote fetch (`connect-src https:`), so a cross-origin frame is the strictly weaker capability — same-origin policy keeps it out of the capsule's DOM / storage, and a framed page cannot call `/api/*` (capsule referers are refused). Denying it broke real apps in the quietest possible way: TiddlyWiki 5.4 loads its official plugin library by appending a hidden `<iframe src="https://tiddlywiki.com/library/<ver>/index.html">` and talking to it over `postMessage` (`$:/core/modules/browser-messaging.js`); when `frame-src` blocks the frame the iframe still reports `loaded`, so *Control Panel → Plugins → Add plugin → Open plugin library* just shows nothing (no visible error) and `$:/temp/RemoteAssetInfo/*` stays empty.
  * `http:` is deliberately **not** in `frame-src`: framing an unauthenticated loopback service (a search engine console, a NAS UI) into the user's window is the one thing this policy still holds. A capsule that needs its own mirror of a plugin library uses an `https:` address.
  * An embedded page is a *separate origin*: it never sees the capsule's storage and the host adds no `frame-ancestors`, because outer `frame-src` only allows a capsule's own prefixes (capsule A cannot frame capsule B).
* **Server-side layer**: browser requests (those carrying `Sec-Fetch-*`) must present a `Referer` from the same capsule (identity = capsule-relative path, shared across layers), otherwise **403**; `/api/*` returns **403** to anything whose Referer is under `/capsules/`. `curl` and tests carry no `Sec-Fetch-*` and are unaffected.
  A request with **no** `Referer` at all is the "the user navigated here" case (address bar, external link, the launcher's `window.open(url, '_blank', 'noopener,noreferrer')`): only a **document** navigation (`Sec-Fetch-Mode: navigate` and not `Sec-Fetch-Dest: iframe/frame/embed/object`) passes; a `fetch` with `referrerPolicy: 'no-referrer'` and an iframe navigation stay 403. Note that `Sec-Fetch-Site` is derived from the *initiator*, not from the Referer header, so the launcher's stripped-Referer navigation still reports `same-origin` — the decision must key off `Sec-Fetch-Dest`, not `Sec-Fetch-Site`. A present `Referer` that is not under `/capsules/` (the main UI, the settings page, another site) is an ordinary navigation and passes.
* `capsules_subdomains = true` (per-capsule override: `capsules_subdomains_overrides = {"chat": true}`) moves each capsule to `http://<slug>.localhost:8790/capsules/…` (slug = lowercase path + first 8 hex of sha1), isolating `localStorage` / IndexedDB / window handles by origin. On capsule hosts `/api/*` is 403 and the main UI 404; GET/HEAD on the main host 302 to the subdomain and writes there are 403. Default off.

## 6. Bookmark-style metadata

`title` (`<title>` → `og:title` → `application-name`), `icon` (largest `<link rel=icon sizes>`; `data:` / `https:` as-is, relative or root paths inlined as `data:` when ≤ 64 KiB per file and ≤ 96 KiB after encoding), `description` (`meta description` → `og:description`). Only the first 64 KiB of the file is read, decoded as utf-8 with a gb18030 retry, and cached by `(mtime_ns, size)`. Empty strings are honest: the display layer falls back to the file name / 💊.

## 6b. Declared metadata and import (`capsules.json`)

The file head is a *default*, not a contract: an author's `<title>` is often a version string, and a title-only file is common. Importing or editing a capsule declares the display data instead, in `capsules.json` beside `settings.json` (same config root, so `IHUB_CONFIG_DIR` moves both):

```json
{"version": 1, "capsules": {"hello/index.html": {"title": "Hello", "icon": "📄", "description": "…", "order": 10}}}
```

* **Key = relpath** (with no layer prefix): a bundled capsule that is edited stays the same entry when its first save copies it into the user layer, so the declared details survive.
* **Every field is optional** and an empty field falls back to the scraped value (`null`/`""` clears one). `icon` accepts an emoji / short label, an `https:` URL or an inlined `data:image/…`; anything else (including `javascript:`) is a **400**, and a rejected write stores nothing.
* **`order` sorts the list** (lower first, ties by relpath). That array is rendered as-is by the launcher and the wall, so ordering is the one field with an effect outside the display layer.
* **The manifest follows the files**: an entry whose file is gone decorates nothing, is counted in `stale_metadata`, and is pruned by the next metadata write. Metadata can never make a capsule exist or disappear; a file dropped into the folder by hand still shows up immediately, just without declared details.
* Import sanitizes the name to **one path segment** (`../evil/x.html` → `x.html`), keeps the `.html`/`.htm` suffix rule, refuses empty files and files over `MAX_BYTES`, and renames on collision (`x-2.html`) unless `replace` is set. A picked file that already lives in the library is **not** copied (`unchanged: true`): it is already a capsule, only its metadata is recorded. Importing creates the library on demand (`_user_capsules_dir_auto`) — that is the zero-configuration path: a machine that never configured anything can import right away, and a turned-off library answers 400 instead of silently creating one.

## 7. Verify

```bash
uv run ihub gui --no-open &
curl -s --noproxy '*' http://127.0.0.1:8790/api/capsules | python3 -m json.tool   # listing, short URLs, limits
curl -sI --noproxy '*' http://127.0.0.1:8790/capsules/<name>                     # no-store + ETag + per-capsule CSP
curl -s -X OPTIONS -D - -o /dev/null --noproxy '*' http://127.0.0.1:8790/capsules/<name> | grep -i dav
# PUT only against a throwaway library (IHUB_CONFIG_DIR + IHUB_SYSTEM_CAPSULES_DIR): it really rewrites the file
make verify-backend                      # capsule listing, scraped + declared metadata, import/delete, resolution, PUT codes, isolation, sandbox, lifecycle, bundled-capsule copy-on-write
cd web && npm run build && npm run smoke  # launcher + settings UI; verify-settings-ui.mjs covers the shell side
cd web && node verify-tiddlywiki-save.mjs # real Chrome: bundled TiddlyWiki autosave → user-layer copy (self-starts a temp backend)
```
