package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/internal/plugin"
)

func runCommands(paths config.Paths, locale string, args []string) int {
	fs := flag.NewFlagSet("commands", flag.ContinueOnError)
	asSchema := fs.Bool("schema", false, "output JSON Schema catalog for AI agents and scripts")
	asJSON := fs.Bool("json", false, "output JSON catalog")
	locFlag := fs.String("locale", "", "override locale")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	loc := i18n.ResolveLocale(*locFlag, locale)
	mgr := plugin.NewManager(paths)
	defer mgr.Close()

	if *asSchema {
		printJSON(map[string]any{
			"ok":     true,
			"schema": "https://json-schema.org/draft/2020-12/schema",
			"tools":  mgr.CLICommandsSchema(loc),
		})
		return 0
	}
	catalog := mgr.CLICommandsCatalog(loc, "")
	if *asJSON {
		printJSON(map[string]any{"ok": true, "count": len(catalog), "commands": catalog})
		return 0
	}
	zh := i18n.NormalizeLocale(loc) == i18n.LocaleZhCN
	if len(catalog) == 0 {
		if zh {
			fmt.Println("当前没有已启用的插件命令行。")
		} else {
			fmt.Println("No enabled plugin CLI commands found.")
		}
		return 0
	}
	for _, c := range catalog {
		cmd, _ := c["command"].(string)
		help, _ := c["help"].(string)
		fmt.Printf("ihub %-16s %s\n", cmd, help)
	}
	return 0
}

func runCapsuleCmd(paths config.Paths, locale string, args []string) int {
	if len(args) == 0 || args[0] == "list" {
		rest := args
		if len(rest) > 0 && rest[0] == "list" {
			rest = rest[1:]
		}
		return runCapsules(paths, locale, rest)
	}
	if args[0] == "new" {
		return runCapsuleNew(paths, locale, args[1:])
	}
	if args[0] == "market" {
		return runCapsuleMarket(locale, args[1:])
	}
	if args[0] == "install" {
		return runCapsuleInstall(paths, locale, args[1:])
	}
	if args[0] == "upgrade" {
		return runCapsuleUpgrade(paths, locale, args[1:])
	}
	zh := i18n.NormalizeLocale(locale) == i18n.LocaleZhCN
	if zh {
		fmt.Fprintf(os.Stderr, "用法：ihub capsule <list | market | install <id|owner/repo> | new <id> | upgrade <id> [新HTML路径或URL]>\n")
	} else {
		fmt.Fprintf(os.Stderr, "Usage: ihub capsule <list | market | install <id|owner/repo> | new <id> | upgrade <id> [new-html-path-or-url]>\n")
	}
	return 2
}

func runCapsuleMarket(locale string, args []string) int {
	fs := flag.NewFlagSet("capsule market", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	catalog, err := capsule.FetchCatalog(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	if *asJSON {
		printJSON(map[string]any{"ok": true, "capsules": catalog})
		return 0
	}
	zh := i18n.NormalizeLocale(locale) == i18n.LocaleZhCN
	if len(catalog) == 0 {
		if zh {
			fmt.Println("胶囊市场当前暂无条目。")
		} else {
			fmt.Println("No capsules listed in catalog yet.")
		}
		return 0
	}
	for _, c := range catalog {
		desc := c.Description
		if zh && c.DescriptionZH != "" {
			desc = c.DescriptionZH
		}
		fmt.Printf("%-18s %-38s %s\n", c.ID, c.Repo, desc)
	}
	return 0
}

func runCapsuleInstall(paths config.Paths, locale string, args []string) int {
	fs := flag.NewFlagSet("capsule install", flag.ContinueOnError)
	asset := fs.String("asset", "", "preferred HTML asset filename")
	ref := fs.String("ref", "", "fallback git branch/ref")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintf(os.Stderr, "Usage: ihub capsule install [--asset <file.html>] [--ref <branch>] <id | owner/repo>\n")
		return 2
	}
	if err := paths.EnsureLayout(); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	store := capsule.NewStore(paths.CapsulesDir)
	metaStore := capsule.NewMetaStore(filepath.Join(paths.StateDir, "capsules.json"))
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	res, err := capsule.InstallFromMarket(ctx, store, metaStore, fs.Arg(0), *asset, *ref)
	if err != nil {
		if errors.Is(err, capsule.ErrSelfContainedLocked) {
			fmt.Fprintf(os.Stderr, "error: %s\n", i18n.T(locale, "err.capsule_self_contained_locked"))
		} else {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
		}
		return 1
	}
	zh := i18n.NormalizeLocale(locale) == i18n.LocaleZhCN
	if zh {
		action := "已安装"
		if res.Upgraded {
			action = "已安全升级"
		}
		fmt.Printf("✓ %s胶囊 %s（%s · 来源 %s/%s）\n", action, res.Relpath, res.Version, res.Repo, res.Method)
	} else {
		action := "Installed"
		if res.Upgraded {
			action = "Upgraded"
		}
		fmt.Printf("✓ %s capsule %s (%s via %s/%s)\n", action, res.Relpath, res.Version, res.Repo, res.Method)
	}
	return 0
}

func runCapsuleUpgrade(paths config.Paths, locale string, args []string) int {
	zh := i18n.NormalizeLocale(locale) == i18n.LocaleZhCN
	if len(args) < 1 {
		if zh {
			fmt.Fprintf(os.Stderr, "用法：ihub capsule upgrade <id|relpath> [新HTML文件路径或https://URL]\n")
		} else {
			fmt.Fprintf(os.Stderr, "Usage: ihub capsule upgrade <id|relpath> [new-html-path-or-url]\n")
		}
		return 2
	}
	store := capsule.NewStore(paths.CapsulesDir)
	metaStore := capsule.NewMetaStore(filepath.Join(paths.StateDir, "capsules.json"))
	targetArg := strings.TrimSpace(args[0])
	sourceArg := ""
	if len(args) >= 2 {
		sourceArg = strings.TrimSpace(args[1])
	}

	// Resolve targetArg: accept exact relpath (e.g. quick-pad/index.html) or directory/name shorthand (quick-pad).
	rel := ""
	for _, e := range store.List() {
		if e.Path == targetArg || e.Name == targetArg || e.Path == targetArg+"/index.html" || e.Path == targetArg+".html" {
			rel = e.Path
			break
		}
	}
	if rel == "" {
		if zh {
			fmt.Fprintf(os.Stderr, "错误：未找到胶囊 %q\n", targetArg)
		} else {
			fmt.Fprintf(os.Stderr, "error: capsule %q not found\n", targetArg)
		}
		return 1
	}

	// No explicit file/URL -> upgrade from bound GitHub repo (or matching catalog ID)
	if sourceArg == "" {
		m := metaStore.GetEntry(rel)
		target := strings.TrimSpace(m.Repo)
		if target == "" {
			target = targetArg
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		res, err := capsule.InstallFromMarket(ctx, store, metaStore, target, m.Asset, "")
		if err != nil {
			if errors.Is(err, capsule.ErrSelfContainedLocked) {
				fmt.Fprintf(os.Stderr, "error: %s\n", i18n.T(locale, "err.capsule_self_contained_locked"))
			} else {
				fmt.Fprintf(os.Stderr, "error: %v\n", err)
			}
			return 1
		}
		if zh {
			fmt.Printf("✓ 已安全升级胶囊 %s 至 %s（%s/%s，已保留 data/ 数据与 .bak 备份）\n", res.Relpath, res.Version, res.Repo, res.Method)
		} else {
			fmt.Printf("✓ Upgraded capsule %s to %s (%s/%s; data/ untouched, .bak saved)\n", res.Relpath, res.Version, res.Repo, res.Method)
		}
		return 0
	}

	var data []byte
	var err error
	if strings.HasPrefix(sourceArg, "https://") || strings.HasPrefix(sourceArg, "http://127.0.0.1") || strings.HasPrefix(sourceArg, "http://localhost") {
		client := &http.Client{Timeout: 20 * time.Second}
		resp, gerr := client.Get(sourceArg)
		if gerr != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", gerr)
			return 1
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			fmt.Fprintf(os.Stderr, "error: download failed (HTTP %d)\n", resp.StatusCode)
			return 1
		}
		data, err = io.ReadAll(io.LimitReader(resp.Body, capsule.MaxCapsuleBytes+1))
	} else {
		data, err = os.ReadFile(config.ExpandHome(sourceArg))
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	if len(data) == 0 || len(data) > capsule.MaxCapsuleBytes {
		fmt.Fprintf(os.Stderr, "error: invalid capsule HTML size (%d bytes)\n", len(data))
		return 1
	}

	if _, err := store.Upgrade(rel, data); err != nil {
		if errors.Is(err, capsule.ErrSelfContainedLocked) {
			fmt.Fprintf(os.Stderr, "error: %s\n", i18n.T(locale, "err.capsule_self_contained_locked"))
		} else {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
		}
		return 1
	}
	if zh {
		fmt.Printf("✓ 已安全升级胶囊 %s（已保留 data/ 数据，上一版 HTML 已备份至 .bak/）\n", rel)
	} else {
		fmt.Printf("✓ Upgraded capsule %s safely (data/ untouched; previous HTML backed up to .bak/)\n", rel)
	}
	return 0
}

func runCapsuleNew(paths config.Paths, locale string, args []string) int {
	fs := flag.NewFlagSet("capsule new", flag.ContinueOnError)
	title := fs.String("title", "", "capsule display title")
	force := fs.Bool("force", false, "overwrite existing capsule")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintf(os.Stderr, "Usage: ihub capsule new [--title <title>] [--force] <id>\n")
		return 2
	}
	id := strings.TrimSpace(fs.Arg(0))
	if err := plugin.ValidateID(id); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 2
	}
	if err := paths.EnsureLayout(); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	displayTitle := strings.TrimSpace(*title)
	if displayTitle == "" {
		displayTitle = id
	}
	dir := filepath.Join(paths.CapsulesDir, id)
	target := filepath.Join(dir, "index.html")
	if !*force {
		if _, err := os.Stat(target); err == nil {
			fmt.Fprintf(os.Stderr, "error: capsule %q already exists at %s (use --force to overwrite)\n", id, target)
			return 1
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "data"), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	html := fmt.Sprintf(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="ihub-capsule-storage" content="data" />
  <title>%s</title>
  <script src="/__ihub/capsule-kit.js"></script>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--ink-0, #111214);
      color: var(--ink-text, #e8e9ec);
    }
    main { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 20px; margin: 0 0 12px; }
    form { display: flex; gap: 8px; margin-bottom: 16px; }
    input, button {
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--ink-line, #2a2d34);
      background: var(--ink-2, #1b1d22);
      color: inherit;
      font: inherit;
    }
    input { flex: 1; }
    button { cursor: pointer; font-weight: 500; }
    ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
    li {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 12px; border-radius: 8px;
      background: var(--ink-1, #16181c); border: 1px solid var(--ink-line, #2a2d34);
    }
    .muted { color: var(--ink-text-3, #888e99); font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <h1>%s</h1>
    <p class="muted">Single-file HTML capsule backed by atomic ETag JSON state (./data/state.json).</p>
    <form id="f">
      <input id="inp" placeholder="Add an entry…" autocomplete="off" />
      <button type="submit">Add</button>
    </form>
    <ul id="list"></ul>
  </main>
  <script>
    const listEl = document.getElementById('list');
    const inp = document.getElementById('inp');
    let state = { items: [] };

    function render() {
      listEl.replaceChildren();
      for (let i = 0; i < state.items.length; i++) {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.textContent = state.items[i];
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '×';
        del.onclick = async () => {
          state.items.splice(i, 1);
          await window.ihubCapsule.state.save(state);
          render();
        };
        li.append(span, del);
        listEl.appendChild(li);
      }
    }

    document.getElementById('f').onsubmit = async (e) => {
      e.preventDefault();
      const val = inp.value.trim();
      if (!val) return;
      state.items.unshift(val);
      inp.value = '';
      await window.ihubCapsule.state.save(state);
      render();
    };

    window.ihubCapsule.state.load({ items: [] }).then((loaded) => {
      state = loaded && Array.isArray(loaded.items) ? loaded : { items: [] };
      render();
    });
  </script>
</body>
</html>
`, displayTitle, displayTitle)

	if err := os.WriteFile(target, []byte(html), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	if i18n.NormalizeLocale(locale) == i18n.LocaleZhCN {
		fmt.Printf("已创建 HTML 胶囊：%s\n访问路径：/capsules/%s/\n", target, id)
	} else {
		fmt.Printf("Created HTML capsule: %s\nURL path: /capsules/%s/\n", target, id)
	}
	return 0
}

func runPluginInit(locale string, args []string) int {
	fs := flag.NewFlagSet("plugin init", flag.ContinueOnError)
	outDir := fs.String("dir", "", "target directory (defaults to ./<id>)")
	lang := fs.String("lang", "go", "backend language template: go | py")
	force := fs.Bool("force", false, "overwrite existing directory files")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() < 1 {
		fmt.Fprintf(os.Stderr, "Usage: ihub plugin init [--dir <path>] [--lang go|py] [--force] <id>\n")
		return 2
	}
	id := strings.TrimSpace(fs.Arg(0))
	if err := plugin.ValidateID(id); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 2
	}
	langClean := strings.ToLower(strings.TrimSpace(*lang))
	if langClean != "go" && langClean != "py" {
		fmt.Fprintf(os.Stderr, "error: unsupported --lang %q (want go or py)\n", *lang)
		return 2
	}
	dir := strings.TrimSpace(*outDir)
	if dir == "" {
		dir = filepath.Join(".", id)
	}
	if !*force {
		if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err == nil {
			fmt.Fprintf(os.Stderr, "error: manifest.json already exists in %s (use --force to overwrite)\n", dir)
			return 1
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "panel"), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}

	cmdSlice := []string{"./" + id}
	if langClean == "py" {
		cmdSlice = []string{"python3", "server.py"}
	}
	manifest := map[string]any{
		"id":      id,
		"version": "0.1.0",
		"name": map[string]string{
			"en":    id,
			"zh-CN": id,
		},
		"description": map[string]string{
			"en":    "Personal micro-tool plugin for ihub",
			"zh-CN": "ihub 个人微工具插件",
		},
		"icon":                 "plugin",
		"command":              cmdSlice,
		"transport":            "auto",
		"panel":                "panel",
		"idle_timeout_seconds": 120,
		"launcher": map[string]any{
			"quick_panel": "panel/quick.html",
			"accepts":     []string{"text"},
		},
		"cli": map[string]any{
			"command": id,
			"help": map[string]string{
				"en":    "Query " + id,
				"zh-CN": "查询 " + id,
			},
			"method": "GET",
			"path":   "/api/query",
			"render": "list-detail",
			"params": []map[string]any{
				{
					"name":       "q",
					"positional": true,
					"nargs":      "*",
					"join":       " ",
					"default":    []string{},
					"help": map[string]string{
						"en":    "Search query",
						"zh-CN": "查询内容",
					},
				},
			},
		},
	}
	mfBytes, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), append(mfBytes, '\n'), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}

	panelHTML := fmt.Sprintf(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>%s</title>
  <style>
    body { margin: 0; padding: 24px; background: var(--ink-0, #111214); color: var(--ink-text, #e8e9ec); font: 14px/1.6 -apple-system, sans-serif; }
    main { max-width: 860px; margin: 0 auto; }
    pre { padding: 12px; border-radius: 8px; background: var(--ink-2, #1b1d22); border: 1px solid var(--ink-line, #2a2d34); }
  </style>
</head>
<body>
  <main>
    <h1>%s</h1>
    <pre id="out">Loading…</pre>
  </main>
  <script>
    fetch('./api/query?q=hello').then(r => r.json()).then(d => {
      document.getElementById('out').textContent = JSON.stringify(d, null, 2);
    });
  </script>
</body>
</html>
`, id, id)

	quickHTML := fmt.Sprintf(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>%s quick</title>
  <style>
    body { margin: 0; padding: 12px; background: var(--ink-1, #15171b); color: var(--ink-text, #e8e9ec); font: 13px/1.5 -apple-system, sans-serif; }
    .item { padding: 8px 10px; border-radius: 8px; background: var(--ink-2, #1c1f25); margin-bottom: 6px; }
  </style>
</head>
<body>
  <div id="items"></div>
  <script>
    const el = document.getElementById('items');
    async function run(q) {
      const res = await fetch('./api/query?q=' + encodeURIComponent(q || ''));
      const data = await res.json();
      el.replaceChildren();
      for (const it of (data.items || [])) {
        const div = document.createElement('div');
        div.className = 'item';
        div.textContent = it.title + (it.subtitle ? ' — ' + it.subtitle : '');
        el.appendChild(div);
      }
    }
    window.addEventListener('message', (ev) => {
      if (!ev.data || typeof ev.data.type !== 'string') return;
      if (ev.data.type === 'ihub:init' || ev.data.type === 'ihub:query-change' || ev.data.type === 'ihub:command-submit') {
        void run(ev.data.query || '');
      }
    });
    window.parent.postMessage({ type: 'ihub:ready' }, '*');
    void run(new URLSearchParams(location.search).get('q') || '');
  </script>
</body>
</html>
`, id)

	if err := os.WriteFile(filepath.Join(dir, "panel", "index.html"), []byte(panelHTML), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	if err := os.WriteFile(filepath.Join(dir, "panel", "quick.html"), []byte(quickHTML), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}

	if langClean == "go" {
		goSrc := fmt.Sprintf(`package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
)

func main() {
	token := os.Getenv("IHUB_TOKEN")
	sock := os.Getenv("IHUB_SOCKET")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "id": %q})
	})
	mux.HandleFunc("GET /api/query", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query().Get("q")
		if q == "" {
			q = "world"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":   true,
			"text": fmt.Sprintf("%s: %%s", q),
			"items": []map[string]any{
				{
					"title":    q,
					"subtitle": "Generated by %s plugin",
					"badge":    "OK",
					"copy":     q,
					"detail":   "# " + q + "\n\nEdit main.go to customize your tool.",
					"fields":   []map[string]string{{"label": "Plugin", "value": %q}},
				},
			},
		})
	})
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("X-IHub-Token")), []byte(token)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
	var (
		ln  net.Listener
		err error
	)
	if sock != "" {
		_ = os.Remove(sock)
		ln, err = net.Listen("unix", sock)
		if err == nil {
			_ = os.Chmod(sock, 0o600)
		}
	} else {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err == nil {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"port": ln.Addr().(*net.TCPAddr).Port})
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	_ = http.Serve(ln, handler)
}
`, id, id, id, id)
		if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte(goSrc), 0o644); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
	} else {
		pySrc := fmt.Sprintf(`#!/usr/bin/env python3
import json, os, socket, socketserver, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

TOKEN = os.environ.get("IHUB_TOKEN", "")
SOCK = os.environ.get("IHUB_SOCKET", "")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        if TOKEN and self.headers.get("X-IHub-Token", "") != TOKEN:
            self.send_response(401)
            self.end_headers()
            return
        u = urlparse(self.path)
        if u.path == "/health":
            payload = {"ok": True, "id": %q}
        else:
            q = (parse_qs(u.query).get("q") or ["world"])[0]
            payload = {
                "ok": True,
                "text": f"%s: {q}",
                "items": [{
                    "title": q,
                    "subtitle": "Generated by %s plugin",
                    "badge": "OK",
                    "copy": q,
                    "detail": f"# {q}\n\nEdit server.py to customize your tool.",
                }],
            }
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

class UnixHTTPServer(socketserver.UnixStreamServer):
    allow_reuse_address = True

if SOCK:
    if os.path.exists(SOCK):
        os.unlink(SOCK)
    srv = UnixHTTPServer(SOCK, Handler)
    os.chmod(SOCK, 0o600)
    srv.serve_forever()
else:
    srv = HTTPServer(("127.0.0.1", 0), Handler)
    sys.stdout.write(json.dumps({"port": srv.server_address[1]}) + "\n")
    sys.stdout.flush()
    srv.serve_forever()
`, id, id, id)
		if err := os.WriteFile(filepath.Join(dir, "server.py"), []byte(pySrc), 0o755); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
	}

	if i18n.NormalizeLocale(locale) == i18n.LocaleZhCN {
		fmt.Printf("已初始化插件脚手架：%s\n", dir)
		if langClean == "go" {
			fmt.Printf("下一步：\n  cd %s && go build -o %s main.go\n  ihub plugin link %s\n  ihub %s hello\n", dir, id, dir, id)
		} else {
			fmt.Printf("下一步：\n  ihub plugin link %s\n  ihub %s hello\n", dir, id)
		}
	} else {
		fmt.Printf("Initialized plugin scaffold in %s\n", dir)
		if langClean == "go" {
			fmt.Printf("Next steps:\n  cd %s && go build -o %s main.go\n  ihub plugin link %s\n  ihub %s hello\n", dir, id, dir, id)
		} else {
			fmt.Printf("Next steps:\n  ihub plugin link %s\n  ihub %s hello\n", dir, id)
		}
	}
	return 0
}
