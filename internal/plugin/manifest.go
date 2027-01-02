// Package plugin implements ihub's language-agnostic, on-demand plugin gateway:
//   - Directory-based discovery in ~/.ihub/plugins/<id>/ (manifest.json + optional command + optional panel/)
//   - Cross-platform HTTP/1.1 (+ SSE) transport over Unix Domain Sockets (0600) or loopback TCP handshake
//   - Per-launch random X-IHub-Token authentication
//   - On-demand startup, idle process reaping (0 resident processes at rest), and SWR tile caching
//   - CLI-only link/install/remove/enable/disable (no Web HTTP install endpoints)
package plugin

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/inkandcoin/ihub/internal/i18n"
)

var idPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

var (
	ErrInvalidID   = errors.New("invalid plugin id: must match [a-z0-9][a-z0-9_-]{0,63}")
	ErrNotFound    = errors.New("plugin not found")
	ErrDisabled    = errors.New("plugin is disabled")
	ErrNoBackend   = errors.New("plugin has no backend command")
	ErrNoPanel     = errors.New("plugin has no static panel")
	ErrInvalidPath = errors.New("invalid path")
)

// TileSpec declares an information wall tile exposed by a plugin.
type TileSpec struct {
	ID    string             `json:"id"`
	Title i18n.LocalizedText `json:"title"`
	Path  string             `json:"path"`
}

// Manifest represents ~/.ihub/plugins/<id>/manifest.json.
type Manifest struct {
	ID                        string             `json:"id"`
	Version                   string             `json:"version"`
	Name                      i18n.LocalizedText `json:"name"`
	Description               i18n.LocalizedText `json:"description"`
	Command                   []string           `json:"command,omitempty"`
	Transport                 string             `json:"transport,omitempty"` // auto | unix | tcp
	Panel                     string             `json:"panel,omitempty"`
	Launcher                  *LauncherSpec      `json:"launcher,omitempty"`
	CacheTTLSeconds           int                `json:"cache_ttl_seconds,omitempty"`
	IdleTimeoutSeconds        int                `json:"idle_timeout_seconds,omitempty"`
	BackgroundIntervalSeconds int                `json:"background_interval_seconds,omitempty"`
	APIPrefixes               []string           `json:"api_prefixes,omitempty"`
	Tiles                     []TileSpec         `json:"tiles,omitempty"`
	CLI                       *CLISpec           `json:"cli,omitempty"`
	Icon                      string             `json:"icon,omitempty"`
	AppIcon                   string             `json:"app_icon,omitempty"`
	DefaultRuntime            string             `json:"default_runtime,omitempty"` // inprocess | process (for plugins with an in-process Go handler)
	InProcessOnly             bool               `json:"inprocess_only,omitempty"`  // plugin must always run in-process (e.g. system clipboard watcher)
}

// Info is the localized, API/CLI-facing metadata of an installed plugin.
type Info struct {
	ID                        string   `json:"id"`
	Version                   string   `json:"version"`
	Name                      string   `json:"name"`
	Description               string   `json:"description"`
	Keywords                  string   `json:"keywords,omitempty"`
	Enabled                   bool     `json:"enabled"`
	Running                   bool     `json:"running"`
	Dir                       string   `json:"dir"`
	Linked                    bool     `json:"linked"`
	InstalledExternal         bool     `json:"installed_external"`
	HasBackend                bool     `json:"has_backend"`
	HasPanel                  bool     `json:"has_panel"`
	PanelURL                  string   `json:"panel_url,omitempty"`
	QuickPanelURL             string   `json:"quick_panel_url,omitempty"`
	Accepts                   []string `json:"accepts,omitempty"`
	Transport                 string   `json:"transport"`
	CacheTTLSeconds           int      `json:"cache_ttl_seconds"`
	IdleTimeoutSeconds        int      `json:"idle_timeout_seconds"`
	BackgroundIntervalSeconds int      `json:"background_interval_seconds"`
	APIPrefixes               []string `json:"api_prefixes,omitempty"`
	TileCount                 int      `json:"tile_count"`
	Icon                      string   `json:"icon,omitempty"`
	AppIcon                   string   `json:"app_icon,omitempty"`
	Runtime                   string   `json:"runtime"`       // actual runtime mode: inprocess | process
	CanInProcess              bool     `json:"can_inprocess"` // plugin provides a compiled Go handler
	InProcessOnly             bool     `json:"inprocess_only"`
}

// LauncherSpec declares optional launcher-specific presentation and context-routing overrides.
// QuickPanel points to an HTML file (or directory with index.html) inside Panel:
// either relative to Panel ("quick.html", ".") or from the plugin root ("panel/quick.html").
// Accepts declares clipboard/context kinds this plugin handles (text, url, color, code, json, image).
type LauncherSpec struct {
	QuickPanel string   `json:"quick_panel,omitempty"`
	Accepts    []string `json:"accepts,omitempty"`
}

var allowedLauncherAccepts = map[string]bool{
	"text":  true,
	"url":   true,
	"color": true,
	"code":  true,
	"json":  true,
	"image": true,
}

func normalizeLauncherAccepts(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		k := strings.ToLower(strings.TrimSpace(entry))
		if !allowedLauncherAccepts[k] {
			return nil, fmt.Errorf("unsupported launcher.accepts kind %q", entry)
		}
		if !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out, nil
}

// normalizeQuickPanelRel resolves launcher.quick_panel to a slash-separated path
// relative to the plugin's Panel root ("" means the panel root index.html).
// It never allows escaping Panel or referencing dot/hidden path segments.
func normalizeQuickPanelRel(panel, quickPanel string) (string, error) {
	if strings.TrimSpace(panel) == "" {
		return "", fmt.Errorf("launcher.quick_panel requires panel")
	}
	raw := strings.TrimSpace(quickPanel)
	if raw == "" || strings.Contains(raw, "\\") {
		return "", fmt.Errorf("invalid quick_panel path %q", quickPanel)
	}
	raw = strings.TrimLeft(raw, "/")
	panelClean := path.Clean(filepath.ToSlash(strings.TrimSpace(panel)))
	var rel string
	switch {
	case raw == "." || raw == panelClean:
		rel = ""
	case strings.HasPrefix(raw, panelClean+"/"):
		rel = strings.TrimPrefix(raw, panelClean+"/")
	default:
		rel = raw
	}
	return rel, nil
}

// ValidateID checks that id is safe for filesystem paths, sockets, and subdomains.
func ValidateID(id string) error {
	if !idPattern.MatchString(id) {
		return fmt.Errorf("%w: %q", ErrInvalidID, id)
	}
	return nil
}

// LoadManifest reads and validates manifest.json inside dir.
func LoadManifest(dir string) (Manifest, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return Manifest{}, fmt.Errorf("read manifest.json in %s: %w", dir, err)
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, fmt.Errorf("parse manifest.json in %s: %w", dir, err)
	}
	if err := ValidateID(m.ID); err != nil {
		return Manifest{}, err
	}
	if m.Version == "" {
		m.Version = "0.1.0"
	}
	if m.Transport == "" {
		m.Transport = "auto"
	}
	switch m.Transport {
	case "auto", "unix", "tcp":
	default:
		return Manifest{}, fmt.Errorf("unsupported transport %q in plugin %q", m.Transport, m.ID)
	}
	if m.CacheTTLSeconds <= 0 {
		m.CacheTTLSeconds = 60
	}
	if m.Panel != "" {
		if _, err := resolveSafeSubpath(dir, m.Panel); err != nil {
			return Manifest{}, fmt.Errorf("invalid panel path %q in plugin %q: %w", m.Panel, m.ID, err)
		}
	}
	if m.Launcher != nil && strings.TrimSpace(m.Launcher.QuickPanel) != "" {
		panelRoot, err := resolveSafeSubpath(dir, m.Panel)
		if err != nil {
			return Manifest{}, fmt.Errorf("invalid panel path %q in plugin %q: %w", m.Panel, m.ID, err)
		}
		rel, err := normalizeQuickPanelRel(m.Panel, m.Launcher.QuickPanel)
		if err != nil {
			return Manifest{}, fmt.Errorf("invalid launcher.quick_panel %q in plugin %q: %w", m.Launcher.QuickPanel, m.ID, err)
		}
		if _, err := resolveSafeSubpath(panelRoot, rel); err != nil {
			return Manifest{}, fmt.Errorf("launcher.quick_panel %q in plugin %q must stay inside panel %q: %w", m.Launcher.QuickPanel, m.ID, m.Panel, err)
		}
	}
	if m.Launcher != nil && len(m.Launcher.Accepts) > 0 {
		normalized, err := normalizeLauncherAccepts(m.Launcher.Accepts)
		if err != nil {
			return Manifest{}, fmt.Errorf("invalid launcher.accepts in plugin %q: %w", m.ID, err)
		}
		m.Launcher.Accepts = normalized
	}
	if rawAppIcon := strings.TrimSpace(m.AppIcon); rawAppIcon != "" && !isExternalIconURI(rawAppIcon) {
		if strings.HasPrefix(rawAppIcon, "/") || strings.HasPrefix(rawAppIcon, "\\") || filepath.IsAbs(rawAppIcon) {
			return Manifest{}, fmt.Errorf("invalid app_icon path %q in plugin %q: must be relative", rawAppIcon, m.ID)
		}
		if !isAllowedIconExt(rawAppIcon) {
			return Manifest{}, fmt.Errorf("unsupported app_icon extension %q in plugin %q", rawAppIcon, m.ID)
		}
		if _, err := resolveSafeSubpath(dir, rawAppIcon); err != nil {
			return Manifest{}, fmt.Errorf("invalid app_icon path %q in plugin %q: %w", rawAppIcon, m.ID, err)
		}
	}
	if m.CLI != nil {
		if err := ValidateCLI(m.CLI); err != nil {
			return Manifest{}, fmt.Errorf("invalid cli declaration in plugin %q: %w", m.ID, err)
		}
	}
	return m, nil
}

func resolveSafeSubpath(root, rel string) (string, error) {
	cleaned := strings.TrimLeft(strings.TrimSpace(rel), "/")
	if cleaned == "" {
		return root, nil
	}
	parts := strings.Split(filepath.ToSlash(cleaned), "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
			return "", ErrInvalidPath
		}
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", ErrInvalidPath
	}
	full := filepath.Join(append([]string{absRoot}, parts...)...)
	absFull, err := filepath.Abs(full)
	if err != nil {
		return "", ErrInvalidPath
	}
	if absFull != absRoot && !strings.HasPrefix(absFull, absRoot+string(os.PathSeparator)) {
		return "", ErrInvalidPath
	}
	return absFull, nil
}

// PanelCSP returns the strict Content-Security-Policy for plugin panel HTML.
func PanelCSP() string {
	return "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'self'"
}
