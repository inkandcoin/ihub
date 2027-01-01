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
	Enabled                   bool     `json:"enabled"`
	Running                   bool     `json:"running"`
	Dir                       string   `json:"dir"`
	Linked                    bool     `json:"linked"`
	InstalledExternal         bool     `json:"installed_external"`
	HasBackend                bool     `json:"has_backend"`
	HasPanel                  bool     `json:"has_panel"`
	PanelURL                  string   `json:"panel_url,omitempty"`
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
