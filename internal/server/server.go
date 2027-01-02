// Package server implements the unified net/http handler shared identically by
// the desktop Wails v3 app and the headless Server Build (-tags server).
package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/internal/launcher"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
	"github.com/inkandcoin/ihub/web"
	"gopkg.in/yaml.v3"
)

// WindowHooks lets desktop builds wire native WebView lifecycle actions into the HTTP API.
type WindowHooks struct {
	OpenWall             func()
	CloseWall            func()
	OpenWidget           func()
	OpenPopout           func(launcher.PopoutOptions)
	SetPopoutPinned      func(targetURL string, alwaysOnTop bool) bool
	ClosePopout          func(targetURL string) bool
	OpenLauncher         func()
	HideLauncher         func()
	SetLauncherPinned    func(bool)
	SetWidgetAlwaysOnTop func(bool)
	ReloadShortcuts      func(map[string]string)
	RefreshTrayStatus    func()
}

// Dependencies groups all core modules served by the HTTP handler.
type Dependencies struct {
	Mode        string
	Paths       config.Paths
	Wall        *wall.Store
	Capsules    *capsule.Store
	Clipboard   *clipboard.Store
	Plugins     *plugin.Manager
	WindowHooks WindowHooks
}

// Cell matches the wall cell wire contract rendered by the 2D Bento Dashboard.
type Cell struct {
	ID          string           `json:"id"`
	Title       string           `json:"title"`
	Status      string           `json:"status"` // ok | warn | alert
	Summary     string           `json:"summary"`
	UpdatedAt   string           `json:"updated_at"`
	Href        string           `json:"href"`
	Zone        string           `json:"zone"` // status | todo
	Order       int              `json:"order"`
	Enabled     bool             `json:"enabled"`
	StaleAfter  int              `json:"stale_after"`
	Source      string           `json:"source"`
	Staleness   string           `json:"staleness,omitempty"`
	SourceError *CellSourceError `json:"source_error,omitempty"`
	Detail      []CellDetailItem `json:"detail,omitempty"`
	Blocks      []CellBlock      `json:"blocks,omitempty"`
	MaxBlocks   int              `json:"max_blocks,omitempty"`
	Icon        string           `json:"icon,omitempty"`
	Variant     string           `json:"variant,omitempty"`
	Embed       *CellEmbed       `json:"embed,omitempty"`
	Abbr        string           `json:"abbr,omitempty"`
}

// CellEmbed carries sandboxed HTML + structured data pushed to an embedded wall card.
type CellEmbed struct {
	HTML   string `json:"html"`
	Height int    `json:"height,omitempty"`
	Data   any    `json:"data,omitempty"`
}

// CellSourceError surfaces real upstream/plugin failures without faking green.
type CellSourceError struct {
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

// CellDetailItem renders one row inside a wall card.
type CellDetailItem struct {
	Text        string `json:"text"`
	Href        string `json:"href,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Description string `json:"description,omitempty"`
	HrefLAN     string `json:"href_lan,omitempty"`
	HrefWAN     string `json:"href_wan,omitempty"`
}

// CellBlock renders a compact label -> value metric chip inside a wall card.
type CellBlock struct {
	Label     string `json:"label"`
	Value     string `json:"value"`
	Tone      string `json:"tone,omitempty"`
	ValueOnly bool   `json:"valueOnly,omitempty"`
}

// ToolEntry represents a workbench tool or plugin exposed on GET /api/tools.
type ToolEntry struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Icon        string   `json:"icon"`
	AppIcon     string   `json:"app_icon,omitempty"`
	Description string   `json:"description"`
	Keywords    string   `json:"keywords,omitempty"`
	Ready       bool     `json:"ready"`
	Status      string   `json:"status"`
	Panel       string   `json:"panel,omitempty"`
	QuickPanel  string   `json:"quick_panel,omitempty"`
	Accepts     []string `json:"accepts,omitempty"`
}

// NewHandler constructs the unified router with subdomain plugin isolation
// and Referer/Origin enforcement on host /api/* routes.
func NewHandler(deps Dependencies) http.Handler {
	if deps.Clipboard == nil {
		deps.Clipboard = clipboard.NewStore(deps.Paths)
	}
	if deps.Plugins != nil {
		deps.Plugins.SetClipboardStore(deps.Clipboard)
		deps.Plugins.SetBuiltinHooks(deps.WindowHooks.HideLauncher)
	}
	usageStore := launcher.NewUsageStore(deps.Paths)
	mux := http.NewServeMux()

	// Host API endpoints (strictly guarded against isolated HTML origins; NO Web plugin install routes).
	api := http.NewServeMux()

	api.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		plugins := deps.Plugins.List(locale, requestBaseURL(r))
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":              true,
			"version":         config.Version,
			"mode":            deps.Mode,
			"locale":          locale,
			"pid":             os.Getpid(),
			"config_root":     deps.Paths.Root,
			"go_alloc_mb":     float64(m.Alloc) / (1024 * 1024),
			"plugins_total":   len(plugins),
			"plugins_running": deps.Plugins.RunningCount(),
		})
	})

	api.HandleFunc("GET /api/tools", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		zh := strings.HasPrefix(strings.ToLower(locale), "zh")
		tools := []ToolEntry{
			{
				ID:          "dashboard",
				Name:        pickZh(zh, "信息墙", "Wall"),
				Icon:        "dashboard",
				Description: pickZh(zh, "2D 拖拽信息墙与插件卡片容器", "2D draggable information wall and plugin tiles"),
				Ready:       true,
				Status:      "ok",
			},
		}
		for _, p := range deps.Plugins.List(locale, requestBaseURL(r)) {
			if !p.Enabled {
				continue
			}
			icon := p.Icon
			if icon == "" {
				icon = "plugin"
			}
			keywords := p.Keywords
			if p.ID == "clipboard" {
				keywords = strings.TrimSpace(keywords + " clipboard cb paste history 剪贴板 历史 粘贴 复制")
			}
			tools = append(tools, ToolEntry{
				ID:          p.ID,
				Name:        p.Name,
				Icon:        icon,
				AppIcon:     p.AppIcon,
				Description: p.Description,
				Keywords:    keywords,
				Ready:       true,
				Status:      "ok",
				Panel:       p.PanelURL,
				QuickPanel:  p.QuickPanelURL,
				Accepts:     p.Accepts,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "tools": tools})
	})

	api.HandleFunc("GET /api/commands", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		if r.URL.Query().Get("schema") == "1" || r.URL.Query().Get("schema") == "true" {
			schemas := []map[string]any{}
			if deps.Plugins != nil {
				schemas = deps.Plugins.CLICommandsSchema(locale)
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":     true,
				"schema": "https://json-schema.org/draft/2020-12/schema",
				"tools":  schemas,
			})
			return
		}
		commands := []map[string]any{}
		if deps.Plugins != nil {
			commands = deps.Plugins.CLICommandsCatalog(locale, requestBaseURL(r))
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "commands": commands})
	})

	// Execute one declared plugin CLI command with the same leaf parser as terminal `ihub <cmd>`.
	// Returns HTTP 200 with {ok: true, result} even when the command itself exits non-zero so the
	// launcher can render captured output/error/hint; invalid requests return 400 {ok:false,error,hint}.
	api.HandleFunc("POST /api/commands/run", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeForRequest(r, deps.Paths)
		var body struct {
			Command string   `json:"command"`
			Sub     string   `json:"sub"`
			Argv    []string `json:"argv"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.bad_json")})
			return
		}
		if deps.Plugins == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "plugin manager unavailable"})
			return
		}
		if body.Argv == nil {
			body.Argv = []string{}
		}
		result, cliErr := deps.Plugins.RunCLICommand(r.Context(), body.Command, body.Sub, body.Argv, locale)
		if cliErr != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": cliErr.Message, "hint": cliErr.Hint})
			return
		}
		if result.OK {
			_, _ = usageStore.RecordCommand(body.Command, formatHistoryCommandLine(body.Command, body.Sub, body.Argv))
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": result})
	}))

	api.HandleFunc("GET /api/launcher/usage", func(w http.ResponseWriter, r *http.Request) {
		snap := usageStore.Snapshot()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":              true,
			"frecency":        snap.Frecency,
			"command_history": snap.CommandHistory,
		})
	})

	api.HandleFunc("POST /api/launcher/usage/hit", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeForRequest(r, deps.Paths)
		var body struct {
			Key string `json:"key"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.bad_json")})
			return
		}
		snap, err := usageStore.RecordHit(body.Key)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":              true,
			"frecency":        snap.Frecency,
			"command_history": snap.CommandHistory,
		})
	}))

	api.HandleFunc("GET /api/dashboard/wall", func(w http.ResponseWriter, r *http.Request) {
		res, err := deps.Wall.Read()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		w.Header().Set("ETag", res.Version)
		writeJSON(w, http.StatusOK, res)
	})

	api.HandleFunc("POST /api/dashboard/wall", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		var body struct {
			Config      wall.PresentationConfig `json:"config"`
			BaseVersion string                  `json:"base_version"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1024*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		ifMatch := body.BaseVersion
		if ifMatch == "" {
			ifMatch = r.Header.Get("If-Match")
		}
		saved, err := deps.Wall.Save(body.Config, ifMatch)
		if errors.Is(err, wall.ErrConflict) {
			writeJSON(w, http.StatusPreconditionFailed, map[string]any{"ok": false, "error": i18n.T(locale, "err.conflict")})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		w.Header().Set("ETag", saved.Version)
		writeJSON(w, http.StatusOK, saved)
	})

	api.HandleFunc("GET /api/dashboard/cells", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		force := r.URL.Query().Get("refresh") == "true"
		cells := buildWallCells(r, deps, cfg, locale, force)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":              true,
			"generated_at":    time.Now().UTC().Format(time.RFC3339),
			"next_refresh_in": 30,
			"total":           len(cells),
			"count":           len(cells),
			"cells":           cells,
		})
	})

	api.HandleFunc("GET /api/dashboard/cells/{id}", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		target := r.PathValue("id")
		for _, c := range buildWallCells(r, deps, cfg, locale, false) {
			if c.ID == target {
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":           true,
					"generated_at": time.Now().UTC().Format(time.RFC3339),
					"cell":         c,
				})
				return
			}
		}
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": i18n.T(locale, "err.not_found")})
	})

	api.HandleFunc("GET /api/dashboard/history", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"points": 0,
			"series": map[string]any{},
		})
	})

	// Alias /api/wall to the same wall store for clean CLI/external callers.
	api.HandleFunc("GET /api/wall", func(w http.ResponseWriter, r *http.Request) {
		res, err := deps.Wall.Read()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		w.Header().Set("ETag", res.Version)
		writeJSON(w, http.StatusOK, res)
	})

	api.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		cfg, etag, err := config.LoadFrom(deps.Paths.ConfigFile)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		w.Header().Set("ETag", etag)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"path":   deps.Paths.ConfigFile,
			"locale": locale,
			"etag":   etag,
			"config": cfg,
			"settings": map[string]any{
				"version":                cfg.Version,
				"ui_language":            locale,
				"app_name":               cfg.AppName,
				"favorite_tools":         cfg.Launcher.FavoriteTools,
				"recent_tools":           cfg.Launcher.RecentTools,
				"capsules_dir":           cfg.Capsules.Dir,
				"capsules_connect_hosts": cfg.Capsules.ConnectHosts,
				"capsules_enabled":       cfg.Capsules.Enabled == nil || *cfg.Capsules.Enabled,
				"panel_isolation":        cfg.Plugins.PanelIsolation,
				"hotkeys": map[string]string{
					"toggle_panel": cfg.Launcher.Hotkey,
				},
				"shortcuts":        cfg.Launcher.Shortcuts,
				"tray_status_cell": cfg.Launcher.TrayStatusCell,
				"launcher": map[string]any{
					"idle_destroy_seconds": cfg.Launcher.IdleDestroySeconds,
					"show_on_start":        cfg.Launcher.ShowOnStart,
					"shortcuts":            cfg.Launcher.Shortcuts,
					"tray_status_cell":     cfg.Launcher.TrayStatusCell,
				},
			},
		})
	})

	api.HandleFunc("PUT /api/settings", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		var raw map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&raw); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}

		// Support both flat updates ({locale, skin, ...}) and dotted key updates ({key, value} / {keys: {...}}).
		updates := make(map[string]any)
		if k, ok := raw["key"].(string); ok && k != "" {
			updates[k] = raw["value"]
		}
		if km, ok := raw["keys"].(map[string]any); ok {
			for k, v := range km {
				updates[k] = v
			}
		}
		for _, k := range []string{"locale", "ui_language", "skin", "theme", "app_name", "hotkey", "idle_destroy_seconds", "favorite_tools", "recent_tools", "shortcuts", "tray_status_cell", "panel_isolation", "capsules_dir", "capsules_enabled", "capsules_connect_hosts"} {
			if v, exists := raw[k]; exists {
				updates[k] = v
			}
		}

		if prRaw, ok := updates["plugin_runtime"]; ok {
			delete(updates, "plugin_runtime")
			pr, _ := prRaw.(map[string]any)
			pid, _ := pr["id"].(string)
			mode, _ := pr["mode"].(string)
			if err := deps.Plugins.SetRuntimeMode(pid, mode); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		etag, err := config.PatchYAML(deps.Paths.ConfigFile, func(doc *yaml.Node) error {
			for k, v := range updates {
				if err := applySettingUpdate(doc, k, v); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		cfg, etag, _ := config.LoadFrom(deps.Paths.ConfigFile)
		if _, changed := updates["shortcuts"]; changed && deps.WindowHooks.ReloadShortcuts != nil {
			deps.WindowHooks.ReloadShortcuts(cfg.Launcher.Shortcuts)
		}
		if _, changed := updates["launcher.shortcuts"]; changed && deps.WindowHooks.ReloadShortcuts != nil {
			deps.WindowHooks.ReloadShortcuts(cfg.Launcher.Shortcuts)
		}
		if _, changed := updates["tray_status_cell"]; changed && deps.WindowHooks.RefreshTrayStatus != nil {
			deps.WindowHooks.RefreshTrayStatus()
		}
		if _, changed := updates["launcher.tray_status_cell"]; changed && deps.WindowHooks.RefreshTrayStatus != nil {
			deps.WindowHooks.RefreshTrayStatus()
		}
		locale := i18n.ResolveLocale("", cfg.Locale)
		w.Header().Set("ETag", etag)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"path":   deps.Paths.ConfigFile,
			"locale": locale,
			"etag":   etag,
			"config": cfg,
			"settings": map[string]any{
				"version":                cfg.Version,
				"ui_language":            locale,
				"app_name":               cfg.AppName,
				"favorite_tools":         cfg.Launcher.FavoriteTools,
				"recent_tools":           cfg.Launcher.RecentTools,
				"shortcuts":              cfg.Launcher.Shortcuts,
				"tray_status_cell":       cfg.Launcher.TrayStatusCell,
				"panel_isolation":        cfg.Plugins.PanelIsolation,
				"capsules_dir":           cfg.Capsules.Dir,
				"capsules_enabled":       cfg.Capsules.Enabled == nil || *cfg.Capsules.Enabled,
				"capsules_connect_hosts": cfg.Capsules.ConnectHosts,
				"hotkeys": map[string]string{
					"toggle_panel": cfg.Launcher.Hotkey,
				},
			},
		})
	}))

	registerCapsuleRoutes(api, deps)

	api.HandleFunc("GET /api/plugins", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		list := deps.Plugins.List(locale, requestBaseURL(r))
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"locale":  locale,
			"count":   len(list),
			"plugins": list,
			"tools":   list,
		})
	})

	api.HandleFunc("GET /api/plugins/catalog", handlePluginCatalog(deps))
	api.HandleFunc("GET /api/plugins/tiles", func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		force := r.URL.Query().Get("refresh") == "true"
		tiles := deps.Plugins.GetAllTiles(r.Context(), locale, force)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "locale": locale, "count": len(tiles), "tiles": tiles})
	})

	api.HandleFunc("GET /api/apps", func(w http.ResponseWriter, r *http.Request) {
		apps := launcher.ScanApps()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": len(apps), "apps": apps})
	})

	api.HandleFunc("GET /api/apps/icon", func(w http.ResponseWriter, r *http.Request) {
		png, err := launcher.AppIconPNG(r.URL.Query().Get("path"))
		if err != nil || len(png) == 0 {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "app icon not found"})
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(png)
	})

	api.HandleFunc("POST /api/apps/launch", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Path string `json:"path"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil || strings.TrimSpace(body.Path) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "path is required"})
			return
		}
		if err := launcher.LaunchApp(body.Path); err != nil {
			writeJSON(w, http.StatusNotImplemented, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	api.HandleFunc("POST /api/window/open", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tool           string `json:"tool"`
			Path           string `json:"path"`
			URL            string `json:"url"`
			Reuse          bool   `json:"reuse"`
			ReuseWorkbench bool   `json:"reuseWorkbench"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		target, err := resolveOpenTarget(requestBaseURL(r), body.Tool, body.Path, body.URL)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		reused := false
		if body.Reuse {
			reused = launcher.OpenOrFocusURL(target, body.ReuseWorkbench)
		} else {
			launcher.OpenExternalURL(target)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "target": target, "reused": reused})
	})

	api.HandleFunc("POST /api/window/open-wall", func(w http.ResponseWriter, r *http.Request) {
		if deps.WindowHooks.OpenWall != nil {
			deps.WindowHooks.OpenWall()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	api.HandleFunc("POST /api/window/close-wall", func(w http.ResponseWriter, r *http.Request) {
		if deps.WindowHooks.CloseWall != nil {
			deps.WindowHooks.CloseWall()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	api.HandleFunc("POST /api/window/open-widget", func(w http.ResponseWriter, r *http.Request) {
		if deps.WindowHooks.OpenWidget != nil {
			deps.WindowHooks.OpenWidget()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	api.HandleFunc("POST /api/window/popout", func(w http.ResponseWriter, r *http.Request) {
		var body launcher.PopoutOptions
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		target, err := resolvePopoutTarget(requestBaseURL(r), body.URL)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		body.URL = target
		opts := launcher.NormalizePopoutOptions(body)
		if deps.WindowHooks.OpenPopout != nil {
			deps.WindowHooks.OpenPopout(opts)
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": "desktop", "url": target})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": "browser", "url": target})
	})
	api.HandleFunc("POST /api/window/widget-always-on-top", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			AlwaysOnTop bool `json:"always_on_top"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if deps.WindowHooks.SetWidgetAlwaysOnTop != nil {
			deps.WindowHooks.SetWidgetAlwaysOnTop(body.AlwaysOnTop)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "always_on_top": body.AlwaysOnTop})
	})

	api.HandleFunc("POST /api/window/open-launcher", func(w http.ResponseWriter, r *http.Request) {
		if deps.WindowHooks.OpenLauncher != nil {
			deps.WindowHooks.OpenLauncher()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	api.HandleFunc("POST /api/window/pin-launcher", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Pinned bool `json:"pinned"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if deps.WindowHooks.SetLauncherPinned != nil {
			deps.WindowHooks.SetLauncherPinned(body.Pinned)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pinned": body.Pinned})
	})

	api.HandleFunc("POST /api/window/hide-launcher", func(w http.ResponseWriter, r *http.Request) {
		if deps.WindowHooks.HideLauncher != nil {
			deps.WindowHooks.HideLauncher()
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	// Write text from a host quick-panel bridge (ihub:paste) to the clipboard and optionally
	// paste it back into the previous app. Only same-origin host pages can call this: /api/
	// sits behind isolatedOriginGuard, so plugin-origin iframes cannot invoke it directly.
	api.HandleFunc("POST /api/clipboard/write-and-paste", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Text      string `json:"text"`
			AutoPaste *bool  `json:"auto_paste"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&body); err != nil || strings.TrimSpace(body.Text) == "" || len(body.Text) > 200*1024 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "non-empty text (<= 200KB) is required"})
			return
		}
		autoPaste := true
		if body.AutoPaste != nil {
			autoPaste = *body.AutoPaste
		}
		item, err := deps.Clipboard.Record(clipboard.NewClip{Content: body.Text, SourceApp: "ihub"})
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		// Hide the launcher before posting Cmd+V so focus returns to the previous app
		// (same ordering as the clipboard plugin's own /paste route).
		if autoPaste && clipboard.IsAccessibilityTrusted() && deps.WindowHooks.HideLauncher != nil {
			deps.WindowHooks.HideLauncher()
		}
		res := clipboard.WriteAndPaste(deps.Clipboard, item, autoPaste)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     res.OK,
			"pasted": res.Pasted,
			"code":   res.Code,
		})
	})

	api.HandleFunc("GET /api/auth/bootstrap", handleAuthBootstrap(deps))
	api.HandleFunc("POST /api/plugins/install", withManagementAuth(deps, handlePluginInstall(deps)))
	api.HandleFunc("POST /api/plugins/remove", withManagementAuth(deps, handlePluginRemove(deps)))
	api.HandleFunc("POST /api/plugins/{id}/enable", withManagementAuth(deps, handlePluginEnable(deps)))

	// Generic plugin-contributed API prefix forwarding (host routes above always take priority).
	api.HandleFunc("/api/{rest...}", func(w http.ResponseWriter, r *http.Request) {
		if plugID, ok := deps.Plugins.MatchAPIPrefix(r.URL.Path); ok {
			cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
			locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
			deps.Plugins.ProxyRequest(&apiPluginProxyWriter{ResponseWriter: w}, r, plugID, r.URL.Path, locale)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
	})

	mux.Handle("/api/", isolatedOriginGuard(deps.Paths, api))

	// Capsules hosting (/capsules/*): static HTML + ./data/ atomic R/W with ETag 412 + CSP.
	mux.HandleFunc("GET /capsules/{path...}", func(w http.ResponseWriter, r *http.Request) {
		rel := r.PathValue("path")
		data, etag, target, err := deps.Capsules.Read(rel)
		if err != nil {
			status := http.StatusNotFound
			if errors.Is(err, capsule.ErrInvalidPath) {
				status = http.StatusBadRequest
			}
			http.Error(w, err.Error(), status)
			return
		}
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		if ext := strings.ToLower(filepath.Ext(target)); ext == ".html" || ext == ".htm" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Security-Policy", capsule.BuildCSP(cfg.Capsules.ConnectHosts))
		} else {
			w.Header().Set("Content-Type", nonHTMLContentType(target))
		}
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
	})

	mux.HandleFunc("OPTIONS /capsules/{path...}", func(w http.ResponseWriter, r *http.Request) {
		if _, err := deps.Capsules.ResolveSafe(r.PathValue("path")); err != nil {
			http.Error(w, "invalid capsule path", http.StatusBadRequest)
			return
		}
		w.Header().Set("DAV", "1")
		w.Header().Set("Allow", "GET, HEAD, OPTIONS, PUT")
		w.Header().Set("MS-Author-Via", "DAV")
		w.WriteHeader(http.StatusNoContent)
	})

	mux.HandleFunc("PUT /capsules/{path...}", func(w http.ResponseWriter, r *http.Request) {
		rel := r.PathValue("path")
		body, err := io.ReadAll(io.LimitReader(r.Body, 32*1024*1024))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		etag, err := deps.Capsules.SaveClientPUT(rel, body, r.Header.Get("If-Match"))
		if errors.Is(err, capsule.ErrHTMLPutForbidden) {
			cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
			loc := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": i18n.T(loc, "err.capsule_html_put_forbidden")})
			return
		}
		if errors.Is(err, capsule.ErrConflict) {
			writeJSON(w, http.StatusPreconditionFailed, map[string]any{"ok": false, "error": "ETag mismatch"})
			return
		}
		if errors.Is(err, capsule.ErrInvalidPath) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		w.Header().Set("ETag", etag)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": rel, "bytes": len(body), "etag": etag})
	})

	// Plugin app icon asset (SVG/PNG/WebP/JPEG; explicit app_icon, auto-discovered icon.svg, or built-in embed).
	mux.HandleFunc("GET /plugins/{id}/icon", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if err := plugin.ValidateID(id); err != nil {
			http.Error(w, "invalid plugin id", http.StatusBadRequest)
			return
		}
		data, ct, err := deps.Plugins.ResolveAppIcon(id)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if strings.HasPrefix(ct, "image/svg+xml") {
			w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
		}
		w.Header().Set("Cache-Control", "public, max-age=300")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	})

	// Fallback path-based plugin panel & API proxy (used on remote hosts where *.ihub.localhost is unavailable).
	mux.HandleFunc("/plugins/{id}/panel/{rest...}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		servePluginRequest(w, r, deps, id, r.PathValue("rest"))
	})

	// Embedded React + Tailwind + react-grid-layout Web UI (SPA fallback to index.html).
	webFS, _ := fs.Sub(web.FS, "dist")
	fileServer := http.FileServer(http.FS(webFS))
	mux.HandleFunc("GET /newtab", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/", http.StatusFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		cleaned := strings.TrimPrefix(r.URL.Path, "/")
		if cleaned == "" || cleaned == "index.html" {
			serveMainIndexHTML(w, r, webFS, deps.Paths)
			return
		}
		if _, err := fs.Stat(webFS, cleaned); err != nil {
			// SPA fallback to localized index.html
			serveMainIndexHTML(w, r, webFS, deps.Paths)
			return
		}
		if strings.HasPrefix(cleaned, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		fileServer.ServeHTTP(w, r)
	})

	// Top-level dispatcher: intercept <id>.ihub.localhost first so isolated plugin origins
	// NEVER reach host /api/* routes!
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__ihub/capsule-kit.js" {
			serveCapsuleKitJS(w, r)
			return
		}
		// Read-only theme/skin tokens for standalone direct pages (not under /api/ so subdomain proxy never swallows it).
		if r.URL.Path == "/__ihub/theme" {
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
			theme := cfg.Wall.Theme
			if theme != "light" {
				theme = "dark"
			}
			skin := cfg.Wall.Skin
			w.Header().Set("Cache-Control", "no-store")
			writeJSON(w, http.StatusOK, map[string]any{
				"theme": theme,
				"skin":  skin,
				"css":   hostInkTokensCSS(theme, skin),
			})
			return
		}
		// Allow an active pop-out floating window on <id>.ihub.localhost (or local host) to toggle
		// its own AlwaysOnTop state. Strictly same-origin and scoped to the caller's own Referer URL.
		if r.URL.Path == "/__ihub/window/pin" {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" {
				u, err := url.Parse(origin)
				if err != nil || !strings.EqualFold(u.Host, r.Host) {
					writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-origin pin toggle forbidden"})
					return
				}
			}
			if sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); sfs != "" && sfs != "same-origin" && sfs != "none" {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-site pin toggle forbidden"})
				return
			}
			var body struct {
				AlwaysOnTop bool `json:"always_on_top"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			ref := strings.TrimSpace(r.Header.Get("Referer"))
			pinned := false
			if ref != "" && deps.WindowHooks.SetPopoutPinned != nil {
				pinned = deps.WindowHooks.SetPopoutPinned(ref, body.AlwaysOnTop)
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "applied": pinned, "always_on_top": body.AlwaysOnTop})
			return
		}
		if r.URL.Path == "/__ihub/window/close" {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" {
				u, err := url.Parse(origin)
				if err != nil || !strings.EqualFold(u.Host, r.Host) {
					writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-origin close forbidden"})
					return
				}
			}
			if sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); sfs != "" && sfs != "same-origin" && sfs != "none" {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-site close forbidden"})
				return
			}
			ref := strings.TrimSpace(r.Header.Get("Referer"))
			closed := false
			if ref != "" && deps.WindowHooks.ClosePopout != nil {
				closed = deps.WindowHooks.ClosePopout(ref)
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "closed": closed})
			return
		}
		if r.URL.Path == "/__ihub/window/open-full" {
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			origin := strings.TrimSpace(r.Header.Get("Origin"))
			if origin != "" {
				u, err := url.Parse(origin)
				if err != nil || !strings.EqualFold(u.Host, r.Host) {
					writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-origin open-full forbidden"})
					return
				}
			}
			if sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); sfs != "" && sfs != "same-origin" && sfs != "none" {
				writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "cross-site open-full forbidden"})
				return
			}
			pluginID, ok := extractPluginSubdomain(r.Host)
			if !ok {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "open-full is only available from plugin origins"})
				return
			}
			var body struct {
				Query string `json:"query"`
			}
			_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
			port := strconv.Itoa(config.DefaultPort)
			if idx := strings.LastIndex(r.Host, ":"); idx > 0 {
				port = r.Host[idx+1:]
			}
			target := "http://127.0.0.1:" + port + "/?tool=" + url.QueryEscape(pluginID)
			if q := strings.TrimSpace(body.Query); q != "" && len(q) <= 128 && !strings.ContainsAny(q, " \r\n\t#") {
				target += "&" + strings.TrimPrefix(q, "?")
			}
			reused := launcher.OpenOrFocusURL(target, true)
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "url": target, "reused": reused})
			return
		}
		if pluginID, ok := extractPluginSubdomain(r.Host); ok {
			sub := strings.TrimPrefix(r.URL.Path, "/")
			servePluginRequest(w, r, deps, pluginID, sub)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func buildWallCells(r *http.Request, deps Dependencies, cfg config.Config, locale string, forceRefresh bool) []Cell {
	zh := strings.HasPrefix(strings.ToLower(locale), "zh")
	nowISO := time.Now().UTC().Format(time.RFC3339)

	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	allocMB := float64(m.Alloc) / (1024 * 1024)
	sysMB := float64(m.Sys) / (1024 * 1024)

	caps := deps.Capsules.List()
	plugs := deps.Plugins.List(locale, requestBaseURL(r))
	runningPlugs := deps.Plugins.RunningCount()

	cells := []Cell{
		{
			ID:         "vitals.host",
			Title:      i18n.T(locale, "status.host_vitals"),
			Status:     "ok",
			Summary:    fmt.Sprintf("Go %.1f MB · %d CPUs · %d goroutines", allocMB, runtime.NumCPU(), runtime.NumGoroutine()),
			UpdatedAt:  nowISO,
			Href:       "",
			Zone:       "status",
			Order:      10,
			Enabled:    true,
			StaleAfter: 60,
			Source:     "vitals",
			Staleness:  "fresh",
			Blocks: []CellBlock{
				{Label: pickZh(zh, "Go 堆", "Heap"), Value: fmt.Sprintf("%.1f MB", allocMB), Tone: "ok"},
				{Label: pickZh(zh, "系统", "Sys"), Value: fmt.Sprintf("%.1f MB", sysMB)},
				{Label: "CPU", Value: fmt.Sprintf("%d", runtime.NumCPU())},
				{Label: pickZh(zh, "协程", "Goroutines"), Value: fmt.Sprintf("%d", runtime.NumGoroutine())},
			},
		},
		{
			ID:         "plugins.gateway",
			Title:      i18n.T(locale, "status.plugins"),
			Status:     "ok",
			Summary:    i18n.T(locale, "status.plugins_summary", len(plugs), runningPlugs),
			UpdatedAt:  nowISO,
			Href:       "",
			Zone:       "status",
			Order:      20,
			Enabled:    true,
			StaleAfter: 60,
			Source:     "plugins",
			Staleness:  "fresh",
			Detail: func() []CellDetailItem {
				var items []CellDetailItem
				for _, p := range plugs {
					state := pickZh(zh, "休眠", "idle")
					if p.Running {
						state = pickZh(zh, "运行中", "running")
					}
					items = append(items, CellDetailItem{
						Text:        fmt.Sprintf("%s (%s)", p.Name, state),
						Href:        p.PanelURL,
						Description: p.Description,
					})
				}
				return items
			}(),
		},
		{
			ID:         "capsules.library",
			Title:      i18n.T(locale, "status.capsules"),
			Status:     "ok",
			Summary:    i18n.T(locale, "status.capsules_summary", len(caps)),
			UpdatedAt:  nowISO,
			Href:       "",
			Zone:       "status",
			Order:      30,
			Enabled:    true,
			StaleAfter: 60,
			Source:     "capsules",
			Staleness:  "fresh",
			Detail: func() []CellDetailItem {
				var items []CellDetailItem
				for _, c := range caps {
					items = append(items, CellDetailItem{
						Text:        c.Name,
						Href:        c.URL,
						Description: c.Path,
					})
				}
				return items
			}(),
		},
	}

	// User-declared cards from ihub.yaml
	for idx, card := range cfg.Wall.Cards {
		id := card.ID
		if id == "" {
			id = fmt.Sprintf("card.%d", idx+1)
		}
		cells = append(cells, Cell{
			ID:         "card." + strings.TrimPrefix(id, "card."),
			Title:      card.Title,
			Status:     "ok",
			Summary:    card.Subtitle,
			UpdatedAt:  nowISO,
			Href:       card.URL,
			Zone:       "status",
			Order:      50 + idx,
			Enabled:    true,
			StaleAfter: 300,
			Source:     "wall",
			Staleness:  "fresh",
			Icon:       card.Icon,
		})
	}

	// SWR plugin tiles (single or multi-cell batch with full rich presentation passthrough)
	for idx, tile := range deps.Plugins.GetAllTiles(r.Context(), locale, forceRefresh) {
		var srcErr *CellSourceError
		if tile.SourceError != nil && tile.SourceError.Message != "" {
			srcErr = &CellSourceError{Message: tile.SourceError.Message, Hint: tile.SourceError.Hint}
		} else if tile.Error != "" {
			srcErr = &CellSourceError{Message: tile.Error, Hint: ""}
		}
		staleness := "fresh"
		if tile.Stale {
			staleness = "stale"
		}
		cellID := tile.ID
		if cellID == "" {
			cellID = fmt.Sprintf("plugin.%s.%s", tile.PluginID, tile.TileID)
		}
		zone := tile.Zone
		if zone != "todo" {
			zone = "status"
		}
		order := tile.Order
		if order <= 0 {
			order = 100 + idx
		}
		staleAfter := tile.StaleAfter
		if staleAfter <= 0 {
			staleAfter = 60
		}
		source := tile.Source
		if source == "" {
			source = tile.PluginID
		}
		var detail []CellDetailItem
		if len(tile.Detail) > 0 {
			detail = make([]CellDetailItem, len(tile.Detail))
			for i, d := range tile.Detail {
				detail[i] = CellDetailItem{
					Text:        d.Text,
					Href:        d.Href,
					Icon:        d.Icon,
					Description: d.Description,
					HrefLAN:     d.HrefLAN,
					HrefWAN:     d.HrefWAN,
				}
			}
		}
		var blocks []CellBlock
		if len(tile.Blocks) > 0 {
			blocks = make([]CellBlock, len(tile.Blocks))
			for i, b := range tile.Blocks {
				blocks[i] = CellBlock{
					Label:     b.Label,
					Value:     b.Value,
					Tone:      b.Tone,
					ValueOnly: b.ValueOnly,
				}
			}
		}
		var embed *CellEmbed
		if tile.Embed != nil && tile.Embed.HTML != "" {
			embed = &CellEmbed{
				HTML:   tile.Embed.HTML,
				Height: tile.Embed.Height,
				Data:   tile.Embed.Data,
			}
		}
		cells = append(cells, Cell{
			ID:          cellID,
			Title:       tile.Title,
			Status:      tile.Status,
			Summary:     tile.Summary,
			UpdatedAt:   time.Unix(tile.UpdatedAt, 0).UTC().Format(time.RFC3339),
			Href:        tile.Href,
			Zone:        zone,
			Order:       order,
			Enabled:     true,
			StaleAfter:  staleAfter,
			Source:      source,
			Staleness:   staleness,
			SourceError: srcErr,
			Detail:      detail,
			Blocks:      blocks,
			MaxBlocks:   tile.MaxBlocks,
			Icon:        tile.Icon,
			Variant:     tile.Variant,
			Embed:       embed,
			Abbr:        tile.Abbr,
		})
	}

	return cells
}

// resolveOpenTarget maps a narrow launcher open request to a safe system-browser URL.
// Never accepts file://, javascript: or custom schemes; relative links are pinned to loopback.
func resolveOpenTarget(reqBase, tool, path, rawURL string) (string, error) {
	base := "http://127.0.0.1:8790"
	if u, err := url.Parse(reqBase); err == nil && u.Hostname() != "" {
		port := u.Port()
		if port != "" {
			base = "http://127.0.0.1:" + port
		}
	}
	switch {
	case strings.TrimSpace(tool) != "":
		t := strings.TrimSpace(tool)
		switch t {
		case "dashboard":
			return base + "/", nil
		case "settings":
			return base + "/?view=settings", nil
		case "capsules":
			return base + "/?view=settings&tab=capsules", nil
		}
		if len(t) > 64 || strings.ContainsAny(t, "/\\ \r\n\t") {
			return "", errors.New("invalid tool id")
		}
		return base + "/?tool=" + url.QueryEscape(t), nil
	case strings.TrimSpace(path) != "":
		p := strings.TrimSpace(path)
		if !strings.HasPrefix(p, "/capsules/") && !strings.HasPrefix(p, "/?") {
			return "", errors.New("only relative /capsules/ or /? paths are allowed")
		}
		return base + p, nil
	case strings.TrimSpace(rawURL) != "":
		u, err := url.Parse(strings.TrimSpace(rawURL))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return "", errors.New("only http:// or https:// URLs may be opened")
		}
		return u.String(), nil
	default:
		return base + "/", nil
	}
}

// resolvePopoutTarget strictly restricts pop-out floating WebViews to same-host loopback
// or isolated <id>.ihub.localhost plugin origins so arbitrary external sites cannot be popped out.
func resolvePopoutTarget(reqBase, rawURL string) (string, error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return "", errors.New("url is required")
	}
	base, err := url.Parse(reqBase)
	if err != nil || base.Host == "" {
		base, _ = url.Parse("http://127.0.0.1:8790")
	}
	if strings.HasPrefix(rawURL, "/") {
		return base.Scheme + "://" + base.Host + rawURL, nil
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", errors.New("invalid popout URL")
	}
	reqHost := strings.ToLower(base.Hostname())
	reqPort := base.Port()
	targetHost := strings.ToLower(u.Hostname())
	targetPort := u.Port()
	sameLoopback := (targetHost == reqHost || targetHost == "127.0.0.1" || targetHost == "localhost") && targetPort == reqPort
	_, isPluginSub := extractPluginSubdomain(u.Host)
	pluginSamePort := isPluginSub && targetPort == reqPort
	if !sameLoopback && !pluginSamePort {
		return "", errors.New("popout only allows local ihub or plugin origins")
	}
	return u.String(), nil
}

func applySettingUpdate(doc *yaml.Node, key string, val any) error {
	encode := func(v any) (*yaml.Node, error) {
		var n yaml.Node
		if err := n.Encode(v); err != nil {
			return nil, err
		}
		return &n, nil
	}
	switch key {
	case "locale", "ui_language":
		if s, ok := val.(string); ok {
			return config.SetYAMLPath(doc, []string{"locale"}, scalarNode(s))
		}
	case "skin":
		if s, ok := val.(string); ok {
			return config.SetYAMLPath(doc, []string{"wall", "skin"}, scalarNode(s))
		}
	case "theme":
		if s, ok := val.(string); ok {
			return config.SetYAMLPath(doc, []string{"wall", "theme"}, scalarNode(s))
		}
	case "app_name":
		if s, ok := val.(string); ok {
			clean := strings.Join(strings.Fields(s), " ")
			if len([]rune(clean)) > 32 {
				return errors.New("app_name must be 32 characters or fewer")
			}
			return config.SetYAMLPath(doc, []string{"app_name"}, scalarNode(clean))
		}
	case "hotkey", "hotkeys.toggle_panel":
		if s, ok := val.(string); ok {
			return config.SetYAMLPath(doc, []string{"launcher", "hotkey"}, scalarNode(s))
		}
	case "idle_destroy_seconds", "launcher.idle_destroy_seconds":
		if f, ok := val.(float64); ok && f > 0 {
			n, err := encode(int(f))
			if err != nil {
				return err
			}
			return config.SetYAMLPath(doc, []string{"launcher", "idle_destroy_seconds"}, n)
		}
	case "favorite_tools":
		n, err := encode(val)
		if err != nil {
			return err
		}
		return config.SetYAMLPath(doc, []string{"launcher", "favorite_tools"}, n)
	case "recent_tools":
		n, err := encode(val)
		if err != nil {
			return err
		}
		return config.SetYAMLPath(doc, []string{"launcher", "recent_tools"}, n)
	case "shortcuts", "launcher.shortcuts":
		rawMap, ok := val.(map[string]any)
		if !ok {
			return errors.New("shortcuts must be a map of hotkey -> tool id")
		}
		cleaned := make(map[string]string, len(rawMap))
		for k, v := range rawMap {
			accel := strings.TrimSpace(k)
			toolID, ok := v.(string)
			if !ok {
				return errors.New("shortcut target must be a string")
			}
			toolID = strings.TrimSpace(toolID)
			if accel == "" || toolID == "" {
				continue
			}
			if len(accel) > 64 || strings.ContainsAny(accel, "\r\n\x00") {
				return errors.New("invalid shortcut accelerator")
			}
			if len(toolID) > 64 || strings.ContainsAny(toolID, "/\\ \r\n\t\x00") {
				return errors.New("invalid shortcut target tool id")
			}
			cleaned[accel] = toolID
		}
		n, err := encode(cleaned)
		if err != nil {
			return err
		}
		return config.SetYAMLPath(doc, []string{"launcher", "shortcuts"}, n)
	case "tray_status_cell", "launcher.tray_status_cell":
		s, ok := val.(string)
		if !ok {
			return errors.New("tray_status_cell must be a string")
		}
		clean := strings.TrimSpace(s)
		if len(clean) > 128 || strings.ContainsAny(clean, "\r\n\x00") {
			return errors.New("invalid tray_status_cell")
		}
		return config.SetYAMLPath(doc, []string{"launcher", "tray_status_cell"}, scalarNode(clean))
	case "panel_isolation":
		if s, ok := val.(string); ok && (s == "subdomain" || s == "off") {
			return config.SetYAMLPath(doc, []string{"plugins", "panel_isolation"}, scalarNode(s))
		}
	case "capsules_dir", "capsules.dir":
		if s, ok := val.(string); ok {
			clean := strings.TrimSpace(s)
			if strings.ContainsAny(clean, "\x00\r\n") {
				return errors.New("invalid capsules_dir")
			}
			return config.SetYAMLPath(doc, []string{"capsules", "dir"}, scalarNode(clean))
		}
		return errors.New("capsules_dir must be a string")
	case "capsules_enabled", "capsules.enabled":
		if b, ok := val.(bool); ok {
			n, err := encode(b)
			if err != nil {
				return err
			}
			return config.SetYAMLPath(doc, []string{"capsules", "enabled"}, n)
		}
		return errors.New("capsules_enabled must be a boolean")
	case "capsules_connect_hosts", "capsules.connect_hosts":
		var list []string
		switch v := val.(type) {
		case []string:
			list = append(list, v...)
		case []any:
			for _, item := range v {
				s, ok := item.(string)
				if !ok {
					return errors.New("capsules_connect_hosts entries must be strings")
				}
				list = append(list, s)
			}
		default:
			return errors.New("capsules_connect_hosts must be a list of strings")
		}
		cleaned := make([]string, 0, len(list))
		for _, item := range list {
			h := strings.TrimSpace(item)
			if h == "" {
				continue
			}
			if strings.ContainsAny(h, " ;'\"\r\n") || strings.Contains(h, "://") || strings.Contains(h, "*") {
				return errors.New("invalid connect host (use exact host:port without scheme, spaces or wildcards)")
			}
			cleaned = append(cleaned, h)
		}
		n, err := encode(cleaned)
		if err != nil {
			return err
		}
		return config.SetYAMLPath(doc, []string{"capsules", "connect_hosts"}, n)
	}
	return nil
}

func servePluginRequest(w http.ResponseWriter, r *http.Request, deps Dependencies, id, sub string) {
	if err := plugin.ValidateID(id); err != nil {
		http.Error(w, "invalid plugin id", http.StatusBadRequest)
		return
	}
	cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
	locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)

	// Backend API routes under /api/* or /tile or /health proxy directly to the plugin process.
	if strings.HasPrefix(sub, "api/") || sub == "api" || sub == "tile" || sub == "health" {
		deps.Plugins.ProxyRequest(w, r, id, "/"+sub, locale)
		return
	}

	// Otherwise serve static panel assets with strict CSP.
	filePath, err := deps.Plugins.ResolvePanelFile(id, sub)
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Security-Policy", plugin.PanelCSP())
	w.Header().Set("Cache-Control", "no-store")
	lang := normalizeHTMLLang(locale)
	// Top-level browser tabs opened on the plugin root URL get plugin HTML directly (no iframe shell),
	// with host theme tokens pre-injected so first paint already uses the active skin.
	if (sub == "" || sub == "index.html") && strings.HasSuffix(strings.ToLower(filePath), ".html") && wantsDirectPanelDocument(r) {
		pluginTitle := id
		for _, info := range deps.Plugins.List(locale, requestBaseURL(r)) {
			if info.ID == id {
				pluginTitle = info.Name
				break
			}
		}
		appBrand := strings.TrimSpace(cfg.AppName)
		if appBrand == "" {
			appBrand = "ihub"
		}
		if raw, err := os.ReadFile(filePath); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Language", lang)
			_, _ = w.Write(renderDirectStandaloneHTML(raw, cfg.Wall.Theme, cfg.Wall.Skin, pluginTitle+" · "+appBrand, lang))
			return
		}
	}
	servePluginPanelFile(w, r, filePath, normalizeHTMLLang(locale), cfg.Wall.Theme)
}

func isolatedOriginGuard(paths config.Paths, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !requestOriginAllowed(r) {
			cfg, _, _ := config.LoadFrom(paths.ConfigFile)
			locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
			writeJSON(w, http.StatusForbidden, map[string]any{
				"ok":    false,
				"code":  "origin_denied",
				"error": i18n.T(locale, "err.origin_denied"),
			})
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func extractPluginSubdomain(hostHeader string) (string, bool) {
	host := strings.ToLower(strings.TrimSpace(hostHeader))
	if idx := strings.LastIndex(host, ":"); idx > 0 {
		host = host[:idx]
	}
	const suffix = ".ihub.localhost"
	if !strings.HasSuffix(host, suffix) {
		return "", false
	}
	id := strings.TrimSuffix(host, suffix)
	if id == "" || strings.Contains(id, ".") {
		return "", false
	}
	return id, true
}

func requestBaseURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if r.Host == "" {
		return ""
	}
	return scheme + "://" + r.Host
}

func pickZh(zh bool, zhText, enText string) string {
	if zh {
		return zhText
	}
	return enText
}

func scalarNode(val string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: val}
}

func formatHistoryCommandLine(command, sub string, argv []string) string {
	parts := []string{strings.TrimSpace(command)}
	if s := strings.TrimSpace(sub); s != "" {
		parts = append(parts, s)
	}
	for _, arg := range argv {
		if arg == "" {
			continue
		}
		if strings.ContainsAny(arg, " \t\"'") {
			parts = append(parts, fmt.Sprintf("%q", arg))
		} else {
			parts = append(parts, arg)
		}
	}
	return strings.TrimSpace(strings.Join(parts, " "))
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
