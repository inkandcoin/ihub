// Package config manages the ~/.ihub directory contract, comment-preserving
// ihub.yaml configuration, .env secrets loading, and atomic file helpers.
package config

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// Version is injected at build time via -ldflags.
var Version = "0.1.0"

// DefaultPort is the default local HTTP port for both desktop and server builds.
const DefaultPort = 8790

// Paths defines the converged ~/.ihub directory layout.
type Paths struct {
	Root        string
	ConfigFile  string
	EnvFile     string
	StateDir    string
	LayoutFile  string
	DataDir     string
	CacheDir    string
	PluginsDir  string
	CapsulesDir string
	RunDir      string
}

// Config represents the single human-edited ~/.ihub/ihub.yaml document.
type Config struct {
	Version  int            `yaml:"version" json:"version"`
	Locale   string         `yaml:"locale" json:"locale"`
	AppName  string         `yaml:"app_name,omitempty" json:"app_name,omitempty"`
	Server   ServerConfig   `yaml:"server" json:"server"`
	Launcher LauncherConfig `yaml:"launcher" json:"launcher"`
	Wall     WallConfig     `yaml:"wall" json:"wall"`
	Capsules CapsulesConfig `yaml:"capsules" json:"capsules"`
	Plugins  PluginsConfig  `yaml:"plugins" json:"plugins"`
}

// ServerConfig controls the unified HTTP listener.
type ServerConfig struct {
	Host string `yaml:"host" json:"host"`
	Port int    `yaml:"port" json:"port"`
}

// LauncherConfig controls the desktop tray, hotkey, and idle WebView lifecycle.
type LauncherConfig struct {
	Hotkey             string            `yaml:"hotkey" json:"hotkey"`
	IdleDestroySeconds int               `yaml:"idle_destroy_seconds" json:"idle_destroy_seconds"`
	ShowOnStart        bool              `yaml:"show_on_start" json:"show_on_start"`
	FavoriteTools      []string          `yaml:"favorite_tools,omitempty" json:"favorite_tools,omitempty"`
	RecentTools        []string          `yaml:"recent_tools,omitempty" json:"recent_tools,omitempty"`
	Shortcuts          map[string]string `yaml:"shortcuts,omitempty" json:"shortcuts,omitempty"`
	TrayStatusCell     string            `yaml:"tray_status_cell,omitempty" json:"tray_status_cell,omitempty"`
}

// WallRegionDecl stores the human-authored metadata of a titled wall group in ihub.yaml.
// View/drag state (span, collapsed) lives in state/layout.json.
type WallRegionDecl struct {
	ID   string `yaml:"id" json:"id"`
	Name string `yaml:"name" json:"name"`
	Page int    `yaml:"page,omitempty" json:"page"`
}

// WallConfig declares the information wall appearance, grouping, and user-authored cards.
type WallConfig struct {
	Theme        string            `yaml:"theme,omitempty" json:"theme"` // dark | light
	Skin         string            `yaml:"skin,omitempty" json:"skin"`   // ihub | moss | cyber | sublucis | vermilion
	Title        string            `yaml:"title,omitempty" json:"title,omitempty"`
	Packing      string            `yaml:"packing,omitempty" json:"packing"`             // compact | free
	PageMode     string            `yaml:"page_mode,omitempty" json:"pageMode"`          // free | fixed
	PageNav      string            `yaml:"page_nav,omitempty" json:"pageNav"`            // bottom | top
	PageNavAlign string            `yaml:"page_nav_align,omitempty" json:"pageNavAlign"` // center | left
	PageLabel    string            `yaml:"page_label,omitempty" json:"pageLabel"`        // number | name
	PageRows     int               `yaml:"page_rows,omitempty" json:"pageRows"`
	Pages        []string          `yaml:"pages,omitempty" json:"pages"`
	Order        []string          `yaml:"order,omitempty" json:"order"`
	Sizes        map[string]string `yaml:"sizes,omitempty" json:"sizes"`
	Hidden       []string          `yaml:"hidden,omitempty" json:"hidden"`
	Regions      []WallRegionDecl  `yaml:"regions,omitempty" json:"regions"`
	Groups       map[string]string `yaml:"groups,omitempty" json:"groups"` // card id -> region id
	Cards        []WallCard        `yaml:"cards,omitempty" json:"cards,omitempty"`
}

// WallCard represents a declarative card/link/widget authored directly in ihub.yaml.
type WallCard struct {
	ID       string `yaml:"id" json:"id"`
	Group    string `yaml:"group,omitempty" json:"group,omitempty"`
	Type     string `yaml:"type" json:"type"` // link | note | service
	Title    string `yaml:"title" json:"title"`
	Subtitle string `yaml:"subtitle,omitempty" json:"subtitle,omitempty"`
	URL      string `yaml:"url,omitempty" json:"url,omitempty"`
	Icon     string `yaml:"icon,omitempty" json:"icon,omitempty"`
}

// CapsulesConfig configures the single-file HTML capsule container.
type CapsulesConfig struct {
	Dir          string   `yaml:"dir,omitempty" json:"dir,omitempty"`
	Enabled      *bool    `yaml:"enabled,omitempty" json:"enabled,omitempty"`
	ConnectHosts []string `yaml:"connect_hosts,omitempty" json:"connect_hosts,omitempty"`
}

// PluginsConfig configures plugin isolation and lifecycle defaults.
type PluginsConfig struct {
	PanelIsolation     string            `yaml:"panel_isolation" json:"panel_isolation"` // subdomain | off
	DefaultIdleSeconds int               `yaml:"default_idle_seconds" json:"default_idle_seconds"`
	Disabled           []string          `yaml:"disabled,omitempty" json:"disabled,omitempty"`
	Runtime            map[string]string `yaml:"runtime,omitempty" json:"runtime,omitempty"` // plugin id -> inprocess | process
}

// DefaultConfig returns sensible defaults for a fresh installation.
func DefaultConfig() Config {
	enabled := true
	return Config{
		Version: 1,
		Locale:  "auto",
		AppName: "ihub",
		Server: ServerConfig{
			Host: "127.0.0.1",
			Port: DefaultPort,
		},
		Launcher: LauncherConfig{
			Hotkey:             "Option+Shift+Space",
			IdleDestroySeconds: 1800,
			ShowOnStart:        false,
			FavoriteTools:      []string{},
			RecentTools:        []string{},
		},
		Wall: WallConfig{
			Theme:        "dark",
			Skin:         "ihub",
			Title:        "ihub",
			Packing:      "compact",
			PageMode:     "free",
			PageNav:      "bottom",
			PageNavAlign: "center",
			PageLabel:    "number",
			PageRows:     0,
			Pages:        []string{},
			Order:        []string{},
			Sizes:        map[string]string{},
			Hidden:       []string{},
			Regions:      []WallRegionDecl{},
			Groups:       map[string]string{},
			Cards:        []WallCard{},
		},
		Capsules: CapsulesConfig{
			Enabled:      &enabled,
			ConnectHosts: []string{},
		},
		Plugins: PluginsConfig{
			PanelIsolation:     "subdomain",
			DefaultIdleSeconds: 120,
			Disabled:           []string{},
		},
	}
}

// ResolveRoot determines the active config root: IHUB_CONFIG_DIR > ~/.ihub.
func ResolveRoot() string {
	if env := strings.TrimSpace(os.Getenv("IHUB_CONFIG_DIR")); env != "" {
		return ExpandHome(env)
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ".ihub"
	}
	return filepath.Join(home, ".ihub")
}

// ResolvePaths builds all directory paths relative to ResolveRoot().
func ResolvePaths() Paths {
	return ResolvePathsFrom(ResolveRoot())
}

// ResolvePathsFrom builds all directory paths relative to root.
func ResolvePathsFrom(root string) Paths {
	p := Paths{
		Root:        root,
		ConfigFile:  filepath.Join(root, "ihub.yaml"),
		EnvFile:     filepath.Join(root, ".env"),
		StateDir:    filepath.Join(root, "state"),
		LayoutFile:  filepath.Join(root, "state", "layout.json"),
		DataDir:     filepath.Join(root, "data"),
		CacheDir:    filepath.Join(root, "cache"),
		PluginsDir:  filepath.Join(root, "plugins"),
		CapsulesDir: filepath.Join(root, "capsules"),
		RunDir:      filepath.Join(root, "run"),
	}
	if cfg, _, err := LoadFrom(p.ConfigFile); err == nil {
		if custom := strings.TrimSpace(cfg.Capsules.Dir); custom != "" {
			p.CapsulesDir = ExpandHome(custom)
		}
	}
	return p
}

// PluginDataDir returns the isolated persistent data directory for a plugin.
func (p Paths) PluginDataDir(id string) string {
	return filepath.Join(p.DataDir, id)
}

// PluginCacheDir returns the disposable cache directory for a plugin.
func (p Paths) PluginCacheDir(id string) string {
	return filepath.Join(p.CacheDir, "plugins", id)
}

// PluginSocketPath returns the Unix Domain Socket path for a plugin.
func (p Paths) PluginSocketPath(id string) string {
	return filepath.Join(p.RunDir, id+".sock")
}

// EnsureLayout creates the standard ~/.ihub subdirectories if missing.
func (p Paths) EnsureLayout() error {
	for _, dir := range []string{p.Root, p.StateDir, p.DataDir, p.CacheDir, p.PluginsDir, p.CapsulesDir, p.RunDir} {
		perm := os.FileMode(0o755)
		if dir == p.RunDir {
			perm = 0o700
		}
		if err := os.MkdirAll(dir, perm); err != nil {
			return fmt.Errorf("create dir %s: %w", dir, err)
		}
	}
	return nil
}

// ExpandHome expands a leading ~/ using the user's home directory.
func ExpandHome(raw string) string {
	if strings.HasPrefix(raw, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return filepath.Join(home, raw[2:])
		}
	}
	return raw
}

// Load reads ihub.yaml from ResolvePaths().ConfigFile, filling in defaults.
func Load() (Config, string, error) {
	return LoadFrom(ResolvePaths().ConfigFile)
}

// LoadFrom reads ihub.yaml from path, returning defaults if the file does not exist yet.
func LoadFrom(path string) (Config, string, error) {
	cfg := DefaultConfig()
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, ETag(nil), nil
		}
		return cfg, "", fmt.Errorf("read %s: %w", path, err)
	}
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return cfg, "", fmt.Errorf("parse %s: %w", path, err)
	}
	normalizeConfig(&cfg)
	return cfg, ETag(raw), nil
}

func normalizeConfig(cfg *Config) {
	if cfg.Server.Host == "" {
		cfg.Server.Host = "127.0.0.1"
	}
	if cfg.Server.Port <= 0 {
		cfg.Server.Port = DefaultPort
	}
	if cfg.Launcher.IdleDestroySeconds <= 0 {
		cfg.Launcher.IdleDestroySeconds = 1800
	}
	if cfg.Launcher.FavoriteTools == nil {
		cfg.Launcher.FavoriteTools = []string{}
	}
	if cfg.Launcher.RecentTools == nil {
		cfg.Launcher.RecentTools = []string{}
	}
	if cfg.Plugins.PanelIsolation == "" {
		cfg.Plugins.PanelIsolation = "subdomain"
	}
	if cfg.Plugins.DefaultIdleSeconds <= 0 {
		cfg.Plugins.DefaultIdleSeconds = 120
	}
	if cfg.Locale == "" {
		cfg.Locale = "auto"
	}
	if cfg.Wall.Theme != "light" {
		cfg.Wall.Theme = "dark"
	}
	switch cfg.Wall.Skin {
	case "ihub", "moss", "cyber", "sublucis", "vermilion":
	default:
		cfg.Wall.Skin = "ihub"
	}
	if cfg.Wall.Packing != "free" {
		cfg.Wall.Packing = "compact"
	}
	if cfg.Wall.PageMode != "fixed" {
		cfg.Wall.PageMode = "free"
	}
	if cfg.Wall.PageNav != "top" {
		cfg.Wall.PageNav = "bottom"
	}
	if cfg.Wall.PageNavAlign != "left" {
		cfg.Wall.PageNavAlign = "center"
	}
	if cfg.Wall.PageLabel != "name" {
		cfg.Wall.PageLabel = "number"
	}
	if cfg.Wall.Sizes == nil {
		cfg.Wall.Sizes = map[string]string{}
	}
	if cfg.Wall.Hidden == nil {
		cfg.Wall.Hidden = []string{}
	}
	if cfg.Wall.Pages == nil {
		cfg.Wall.Pages = []string{}
	}
	if cfg.Wall.Order == nil {
		cfg.Wall.Order = []string{}
	}
	if cfg.Wall.Regions == nil {
		cfg.Wall.Regions = []WallRegionDecl{}
	}
	if cfg.Wall.Groups == nil {
		cfg.Wall.Groups = map[string]string{}
	}
	if cfg.Wall.Cards == nil {
		cfg.Wall.Cards = []WallCard{}
	}
}

// DefaultYAMLText returns a cleanly commented starter ihub.yaml document.
func DefaultYAMLText() []byte {
	return []byte(`# ihub configuration — human-edited, comments are preserved across updates.
version: 1
locale: auto # auto | en | zh-CN
app_name: ihub

server:
  host: 127.0.0.1
  port: 8790

launcher:
  hotkey: Option+Shift+Space
  idle_destroy_seconds: 1800 # Auto-destroy launcher WebView after idle timeout (seconds)
  show_on_start: false

wall:
  theme: dark # dark | light
  skin: ihub # ihub | moss | cyber | sublucis | vermilion
  title: ihub
  packing: compact # compact | free
  page_mode: free # free | fixed
  page_nav: bottom # bottom | top
  page_nav_align: center # center | left
  page_label: number # number | name
  page_rows: 0

capsules:
  # dir: ~/my-capsules # Optional custom capsule directory
  connect_hosts: []

plugins:
  panel_isolation: subdomain # subdomain | off
  default_idle_seconds: 120
  disabled: []
`)
}

// PatchYAML mutates ihub.yaml through a yaml.v3 Node tree so existing comments
// and key ordering remain intact, then writes atomically.
func PatchYAML(path string, mutate func(doc *yaml.Node) error) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			raw = DefaultYAMLText()
		} else {
			return "", fmt.Errorf("read %s: %w", path, err)
		}
	}

	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return "", fmt.Errorf("parse yaml %s: %w", path, err)
	}
	if doc.Kind == 0 || len(doc.Content) == 0 {
		if err := yaml.Unmarshal(DefaultYAMLText(), &doc); err != nil {
			return "", err
		}
	}

	root := doc.Content[0]
	if root.Kind != yaml.MappingNode {
		return "", errors.New("ihub.yaml root must be a YAML mapping")
	}
	if err := mutate(root); err != nil {
		return "", err
	}

	var buf strings.Builder
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(&doc); err != nil {
		return "", fmt.Errorf("encode yaml: %w", err)
	}
	_ = enc.Close()

	out := []byte(buf.String())
	if err := WriteFileAtomic(path, out, 0o644); err != nil {
		return "", err
	}
	return ETag(out), nil
}

// SetYAMLPath updates or inserts a nested YAML node along keys while preserving comments.
func SetYAMLPath(mapping *yaml.Node, keys []string, value *yaml.Node) error {
	if len(keys) == 0 {
		return errors.New("empty yaml path")
	}
	cur := mapping
	for i, key := range keys {
		if cur.Kind != yaml.MappingNode {
			return fmt.Errorf("expected mapping at %q", key)
		}
		foundIdx := -1
		for j := 0; j+1 < len(cur.Content); j += 2 {
			if cur.Content[j].Value == key {
				foundIdx = j
				break
			}
		}
		if i == len(keys)-1 {
			if foundIdx >= 0 {
				existing := cur.Content[foundIdx+1]
				if value.LineComment == "" {
					value.LineComment = existing.LineComment
				}
				if value.HeadComment == "" {
					value.HeadComment = existing.HeadComment
				}
				cur.Content[foundIdx+1] = value
			} else {
				cur.Content = append(cur.Content,
					&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
					value,
				)
			}
			return nil
		}
		if foundIdx >= 0 {
			cur = cur.Content[foundIdx+1]
		} else {
			child := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
			cur.Content = append(cur.Content,
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key},
				child,
			)
			cur = child
		}
	}
	return nil
}

// LoadEnv parses simple KEY=VALUE lines from ~/.ihub/.env without mutating os.Environ.
func LoadEnv(path string) map[string]string {
	out := make(map[string]string)
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		if k != "" {
			out[k] = v
		}
	}
	return out
}

// ETag computes a stable strong ETag for content bytes.
func ETag(data []byte) string {
	sum := sha256.Sum256(data)
	return fmt.Sprintf(`"sha256-%s"`, hex.EncodeToString(sum[:12]))
}

// WriteFileAtomic writes data to a temp file in the target directory and renames it atomically.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, ".ihub-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("atomic rename %s: %w", path, err)
	}
	cleanup = false
	return nil
}
