---
name: capsule
description: Write a single-file HTML page ("capsule") into a ihub library — a dashboard, a chart, a mini tool, a form, a slide deck — and hand back a URL that opens in the browser and on the wall. Use when the person asks for something they should look at and keep, and ihub is on this machine.
---

# Writing a capsule

A **capsule** is one `.html` file in ihub's library. It is served as a real page at
`http://127.0.0.1:8790/capsules/<name>` with its own origin rules, it can save data next to itself, and
it shows up in the app (wall icon, library list) the moment the file exists. There is no build step, no
manifest, no registration: **the file is the artifact**.

Use this instead of handing over an HTML file when the person asked for something to *look at* (a
chart, a dashboard, a calculator, a game, a checklist, a deck) and ihub is running on this machine.

## The fast path (MCP)

ihub's MCP server (`ihub mcp`) exposes three tools. Prefer them over writing files by hand: they pick
the right library, set the metadata, and answer with the URL.

| Tool | Does |
| --- | --- |
| `capsule_write` | `{name, html, title?, icon?, description?, order?, replace?}` → writes the page, returns `{name, url, path, bytes, replaced, previous}` |
| `capsule_list` | every capsule with `{name, title, description, url, bytes}` — call it before naming a new one |
| `capsule_read` | `{name}` → `{html, title, description, url}` — read before you rewrite |

`replace: true` overwrites the same file and keeps the previous version under `.history/` inside the
library; without it, a name that exists becomes `name-2.html`.

Without MCP, the same thing over HTTP:

```bash
curl -s -X POST http://127.0.0.1:8790/api/capsules/import \
  -H 'Content-Type: application/json' \
  -d "$(jq -n --arg f deck.html --rawfile c deck.html '{filename:$f, content:$c, replace:true}')"
```

or just write the file into the library directory and it appears (find it with
`curl -s http://127.0.0.1:8790/api/capsules | jq -r .capsules_dir`).

## What the page may do

- **One file.** Inline `<style>` / `<script>`; no bundler, no separate assets.
- **https is allowed** for `script`, `style`, `img`, `font`, `media`, `frame` and `connect` — Chart.js,
  d3, fonts and images from a CDN work.
- **http is not** (except the `connect` allowlist in settings, which defaults to `127.0.0.1:11434` for
  a local model). So `http://192.168.x.x/api` in a page will be blocked; ask for an https endpoint or
  have ihub fetch the data instead.
- **No access to the dashboard.** `/api/*` answers 403 to a capsule, and the page cannot reach the
  parent window. It is a page, not a plugin.
- **Its own data folder.** For a folder capsule (`deck/index.html`), `PUT ./data/x.json` works
  (`OPTIONS` answers `DAV`, `PUT`/`DELETE` create and remove; 32 MiB per file). That is how a page
  remembers what the person typed. A loose `page.html` has no data folder — use `localStorage` there,
  and say so, because it does not travel with the library.
- **Theme**: the page is its own document. Respect `prefers-color-scheme` (or read `?theme=light|dark`
  if you add it) — do not assume the dashboard's palette.

Limits: 32 MiB per file, 200 capsules, file names are `[A-Za-z0-9._-]` (a path is stripped, `..` and
dot-leading names are refused).

## Recipes

- **A chart page**: `<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>`, one `<canvas>`,
  inline data or `fetch` an https endpoint. Give the canvas a fixed height; the page is inside a
  dashboard card sometimes, and a 100%-height canvas collapses.
- **A slide deck**: one `<section>` per slide, arrow keys switch (`keydown` → `scrollIntoView`), 16:9
  with `aspect-ratio`. Speaker notes in `<aside hidden>`.
- **A mini tool** (converter, calculator, checklist): plain HTML + a `<script>`, state in
  `localStorage`; if the state matters, make it a folder capsule and `PUT ./data/state.json`.
- **Something live**: prefer server-rendered numbers from ihub (a card) over the page polling the
  network — the page's `connect-src` is deliberately narrow.

## Writing it well

- Start from the person's words, not a template: the title they asked for, the numbers they named.
- Set `title` (and a one-line `description`) on `capsule_write`; the library and the wall show those
  instead of the `<title>` tag.
- Keep it one screen. A dashboard card previews the top ~160px; the full page opens in a tab.
- Say where it is: reply with the returned `url` (and that it is on the wall), not with the HTML.
- To change it later: `capsule_read` → edit → `capsule_write` with `replace: true`. The previous
  version stays in `.history/`.

## Safety

- Never put a secret (token, password, API key) in the page — capsules are files in a folder that gets
  backed up, git-committed and copied to other machines.
- Treat third-party scripts like any dependency: one CDN, pinned version, no `eval` of fetched text.
- A page that needs the person's data from another service should get it through ihub (a card or a
  plugin), not by asking them to paste credentials into a web page.
