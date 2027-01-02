package plugin

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
)

// TileDetailItem is one optional row inside a plugin-provided wall tile.
type TileDetailItem struct {
	Text        string `json:"text"`
	Href        string `json:"href,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Description string `json:"description,omitempty"`
	HrefLAN     string `json:"href_lan,omitempty"`
	HrefWAN     string `json:"href_wan,omitempty"`
}

// TileBlock is one optional label/value metric chip inside a plugin-provided wall tile.
type TileBlock struct {
	Label     string `json:"label"`
	Value     string `json:"value"`
	Tone      string `json:"tone,omitempty"`
	ValueOnly bool   `json:"valueOnly,omitempty"`
}

// TileEmbed carries optional sandboxed HTML + structured data for an embedded wall card.
type TileEmbed struct {
	HTML   string `json:"html"`
	Height int    `json:"height,omitempty"`
	Data   any    `json:"data,omitempty"`
}

// TileSourceError captures structured upstream/plugin fetch errors without faking green.
type TileSourceError struct {
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
}

// TileResult represents one cached or freshly fetched plugin tile.
type TileResult struct {
	PluginID    string           `json:"plugin_id"`
	TileID      string           `json:"tile_id"`
	ID          string           `json:"id,omitempty"`
	Title       string           `json:"title"`
	Status      string           `json:"status"` // ok | warn | alert
	Summary     string           `json:"summary"`
	Href        string           `json:"href,omitempty"`
	Zone        string           `json:"zone,omitempty"`
	Order       int              `json:"order,omitempty"`
	StaleAfter  int              `json:"stale_after,omitempty"`
	Source      string           `json:"source,omitempty"`
	Icon        string           `json:"icon,omitempty"`
	Variant     string           `json:"variant,omitempty"`
	Abbr        string           `json:"abbr,omitempty"`
	MaxBlocks   int              `json:"max_blocks,omitempty"`
	Detail      []TileDetailItem `json:"detail,omitempty"`
	Blocks      []TileBlock      `json:"blocks,omitempty"`
	Embed       *TileEmbed       `json:"embed,omitempty"`
	SourceError *TileSourceError `json:"source_error,omitempty"`
	Data        any              `json:"data,omitempty"`
	UpdatedAt   int64            `json:"updated_at"`
	Stale       bool             `json:"stale"`
	Error       string           `json:"error,omitempty"`
}

type cachedTilesFile struct {
	FetchedAt int64        `json:"fetched_at"`
	Locale    string       `json:"locale"`
	Tiles     []TileResult `json:"tiles"`
}

type runningPlugin struct {
	id         string
	cmd        *exec.Cmd
	token      string
	network    string // "unix" or "tcp"
	address    string // socket path or "127.0.0.1:port"
	transport  *http.Transport
	client     *http.Client
	proxy      *httputil.ReverseProxy
	idleAfter  time.Duration
	lastUsed   time.Time
	mu         sync.Mutex
	done       chan struct{}
	socketPath string
}

func (rp *runningPlugin) touch() {
	rp.mu.Lock()
	rp.lastUsed = time.Now()
	rp.mu.Unlock()
}

func (rp *runningPlugin) idleFor() time.Duration {
	rp.mu.Lock()
	defer rp.mu.Unlock()
	return time.Since(rp.lastUsed)
}

func (rp *runningPlugin) alive() bool {
	select {
	case <-rp.done:
		return false
	default:
		return true
	}
}

// Manager discovers plugins, wakes them on demand, proxies HTTP/SSE traffic,
// maintains SWR tile caches, and reaps idle processes.
type Manager struct {
	paths config.Paths

	mu           sync.Mutex
	running      map[string]*runningPlugin
	starting     map[string]chan struct{}
	bgLastRun    map[string]time.Time
	stopCh       chan struct{}
	stopOnce     sync.Once
	refreshing   map[string]bool
	builtins     map[string]builtinEntry
	local        map[string]*localBackend
	clipMu       sync.RWMutex
	clipStore    *clipboard.Store
	hideLauncher func()
	socketSuffix string
}

// SetSocketNamespace isolates spawned plugin sockets from a concurrently running host's
// default sockets (used by short-lived CLI fallback Managers).
func (m *Manager) SetSocketNamespace(ns string) {
	clean := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '-'
	}, strings.TrimSpace(ns))
	m.socketSuffix = clean
}

// NewManager creates a Manager rooted at paths and starts its idle reaper loop.
func NewManager(paths config.Paths) *Manager {
	m := &Manager{
		paths:      paths,
		running:    make(map[string]*runningPlugin),
		starting:   make(map[string]chan struct{}),
		bgLastRun:  make(map[string]time.Time),
		stopCh:     make(chan struct{}),
		refreshing: make(map[string]bool),
		local:      make(map[string]*localBackend),
	}
	m.builtins = builtinSpecs(paths, nil)
	m.builtins["clipboard"] = m.clipboardBuiltinEntry()
	if strings.HasSuffix(os.Args[0], ".test") {
		// Never spawn a `go test` binary as a plugin subprocess; in-process mode still works.
		for id, b := range m.builtins {
			b.manifest.Command = nil
			m.builtins[id] = b
		}
	}
	go m.reaperLoop()
	return m
}

// Close stops all running plugin processes and the background reaper.
func (m *Manager) Close() {
	m.stopOnce.Do(func() { close(m.stopCh) })
	m.mu.Lock()
	procs := make([]*runningPlugin, 0, len(m.running))
	for _, rp := range m.running {
		procs = append(procs, rp)
	}
	m.running = make(map[string]*runningPlugin)
	m.local = make(map[string]*localBackend)
	m.mu.Unlock()

	for _, rp := range procs {
		stopRunningPlugin(rp)
	}
}

func (m *Manager) reaperLoop() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-ticker.C:
			m.reapIdle()
			m.tickBackgroundIntervals()
		}
	}
}

func (m *Manager) reapIdle() {
	type candidate struct {
		id string
		rp *runningPlugin
	}
	var candidates []candidate
	m.mu.Lock()
	for id, rp := range m.running {
		if !rp.alive() {
			delete(m.running, id)
			continue
		}
		if rp.idleFor() >= rp.idleAfter {
			candidates = append(candidates, candidate{id: id, rp: rp})
		}
	}
	m.mu.Unlock()

	if len(candidates) == 0 {
		return
	}
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)

	var toStop []*runningPlugin
	for _, c := range candidates {
		if probePluginBusy(c.rp, cfg.Locale) {
			m.mu.Lock()
			if m.running[c.id] == c.rp && c.rp.alive() {
				c.rp.touch()
			}
			m.mu.Unlock()
			continue
		}
		m.mu.Lock()
		if m.running[c.id] == c.rp && c.rp.alive() && c.rp.idleFor() >= c.rp.idleAfter {
			delete(m.running, c.id)
			toStop = append(toStop, c.rp)
		}
		m.mu.Unlock()
	}
	for _, rp := range toStop {
		stopRunningPlugin(rp)
	}
}

// probePluginBusy asks a running plugin whether it is busy (e.g. playing media).
// Only a 200 JSON response with explicit "busy": true keeps the plugin alive.
func probePluginBusy(rp *runningPlugin, locale string) bool {
	if rp.client == nil || !rp.alive() {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://plugin.local/health", nil)
	if err != nil {
		return false
	}
	req.Header.Set("X-IHub-Token", rp.token)
	req.Header.Set("X-IHub-Locale", locale)

	client := *rp.client
	client.Timeout = 2 * time.Second
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return false
	}
	var payload struct {
		Busy *bool `json:"busy"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Busy == nil {
		return false
	}
	return *payload.Busy
}

func (m *Manager) tickBackgroundIntervals() {
	cfg, _, err := config.LoadFrom(m.paths.ConfigFile)
	if err != nil {
		return
	}
	disabled := disabledSet(cfg.Plugins.Disabled)
	discovered := m.discover()
	for _, item := range discovered {
		if disabled[item.manifest.ID] || item.manifest.BackgroundIntervalSeconds <= 0 || len(item.manifest.Command) == 0 {
			continue
		}
		interval := time.Duration(item.manifest.BackgroundIntervalSeconds) * time.Second
		m.mu.Lock()
		last := m.bgLastRun[item.manifest.ID]
		due := time.Since(last) >= interval
		if due {
			m.bgLastRun[item.manifest.ID] = time.Now()
		}
		m.mu.Unlock()
		if due {
			go func(id string) {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_, _ = m.refreshPluginTiles(ctx, id, cfg.Locale)
				// Background tasks wake briefly, refresh cache, and exit immediately.
				m.Stop(id)
			}(item.manifest.ID)
		}
	}
}

type discoveredPlugin struct {
	manifest Manifest
	dir      string
	linked   bool
}

func (m *Manager) discover() []discoveredPlugin {
	var out []discoveredPlugin
	builtinIDs := map[string]bool{}
	for id, b := range m.builtins {
		builtinIDs[id] = true
		out = append(out, discoveredPlugin{
			manifest: b.manifest,
			dir:      b.dir,
			linked:   false,
		})
	}

	entries, err := os.ReadDir(m.paths.PluginsDir)
	if err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".") {
				continue
			}
			full := filepath.Join(m.paths.PluginsDir, e.Name())
			lstat, err := os.Lstat(full)
			if err != nil {
				continue
			}
			linked := lstat.Mode()&os.ModeSymlink != 0
			stat, err := os.Stat(full)
			if err != nil || !stat.IsDir() {
				continue
			}
			manifest, err := LoadManifest(full)
			if err != nil || builtinIDs[manifest.ID] {
				continue
			}
			out = append(out, discoveredPlugin{
				manifest: manifest,
				dir:      full,
				linked:   linked,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].manifest.ID < out[j].manifest.ID })
	return out
}

func (m *Manager) find(id string) (discoveredPlugin, bool) {
	if err := ValidateID(id); err != nil {
		return discoveredPlugin{}, false
	}
	for _, d := range m.discover() {
		if d.manifest.ID == id {
			return d, true
		}
	}
	return discoveredPlugin{}, false
}

// List returns all discovered plugins localized for locale.
func (m *Manager) List(locale, hostBaseURL string) []Info {
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	disabled := disabledSet(cfg.Plugins.Disabled)
	discovered := m.discover()

	m.mu.Lock()
	runningSnap := make(map[string]bool, len(m.running))
	for id, rp := range m.running {
		if rp.alive() {
			runningSnap[id] = true
		}
	}
	m.mu.Unlock()

	out := make([]Info, 0, len(discovered))
	for _, d := range discovered {
		mf := d.manifest
		idle := mf.IdleTimeoutSeconds
		if idle <= 0 {
			idle = cfg.Plugins.DefaultIdleSeconds
		}
		hasPanel := false
		panelURL := ""
		quickPanelURL := ""
		if mf.Panel != "" {
			if panelDir, err := resolveSafeSubpath(d.dir, mf.Panel); err == nil {
				if st, err := os.Stat(panelDir); err == nil && st.IsDir() {
					hasPanel = true
					panelURL = formatPanelURL(mf.ID, cfg.Plugins.PanelIsolation, hostBaseURL)
					if mf.Launcher != nil && strings.TrimSpace(mf.Launcher.QuickPanel) != "" {
						quickPanelURL = quickPanelURLFor(d.dir, mf.Panel, mf.Launcher.QuickPanel, panelURL)
					}
				}
			}
		}
		var accepts []string
		if mf.Launcher != nil && len(mf.Launcher.Accepts) > 0 {
			accepts = append([]string(nil), mf.Launcher.Accepts...)
		}
		out = append(out, Info{
			ID:                        mf.ID,
			Version:                   mf.Version,
			Name:                      mf.Name.Resolve(locale, mf.ID),
			Description:               mf.Description.Resolve(locale, ""),
			Keywords:                  strings.TrimSpace(mf.Name.Resolve("zh-CN", "") + " " + mf.Name.Resolve("en", "") + " " + mf.Description.Resolve("zh-CN", "") + " " + mf.Description.Resolve("en", "")),
			Enabled:                   !disabled[mf.ID],
			Running:                   runningSnap[mf.ID],
			Dir:                       d.dir,
			Linked:                    d.linked,
			InstalledExternal:         strings.HasPrefix(filepath.Clean(d.dir), filepath.Clean(m.paths.PluginsDir)+string(filepath.Separator)),
			HasBackend:                len(mf.Command) > 0 || hasBuiltin(m.builtins, mf.ID),
			HasPanel:                  hasPanel,
			PanelURL:                  panelURL,
			QuickPanelURL:             quickPanelURL,
			Accepts:                   accepts,
			Transport:                 effectiveTransport(mf.Transport),
			CacheTTLSeconds:           mf.CacheTTLSeconds,
			IdleTimeoutSeconds:        idle,
			BackgroundIntervalSeconds: mf.BackgroundIntervalSeconds,
			APIPrefixes:               mf.APIPrefixes,
			TileCount:                 len(mf.Tiles),
			Icon:                      mf.Icon,
			AppIcon:                   m.resolveAppIconURL(d),
			Runtime:                   m.effectiveRuntime(mf, cfg.Plugins.Runtime),
			CanInProcess:              hasBuiltin(m.builtins, mf.ID),
			InProcessOnly:             mf.InProcessOnly,
		})
	}
	return out
}

// quickPanelURLFor resolves a validated quick_panel entry inside panelRoot and joins it
// onto the root panel URL (preserving trailing slash for directory quick panels).
func quickPanelURLFor(pluginDir, panel, quickPanel, panelURL string) string {
	panelRoot, err := resolveSafeSubpath(pluginDir, panel)
	if err != nil {
		return ""
	}
	rel, err := normalizeQuickPanelRel(panel, quickPanel)
	if err != nil {
		return ""
	}
	target := panelRoot
	if rel != "" {
		target, err = resolveSafeSubpath(panelRoot, rel)
		if err != nil {
			return ""
		}
	}
	st, err := os.Stat(target)
	if err != nil {
		return ""
	}
	urlRel := ""
	if st.IsDir() {
		if idx, err := os.Stat(filepath.Join(target, "index.html")); err != nil || idx.IsDir() {
			return ""
		}
		if rel != "" {
			urlRel = rel + "/"
		}
	} else {
		urlRel = rel
	}
	if urlRel == "" {
		return panelURL
	}
	parts := strings.Split(urlRel, "/")
	for i, seg := range parts {
		parts[i] = url.PathEscape(seg)
	}
	return panelURL + strings.Join(parts, "/")
}

func formatPanelURL(id, isolation, hostBaseURL string) string {
	if isolation == "subdomain" && hostBaseURL != "" {
		if u, err := url.Parse(hostBaseURL); err == nil {
			host := u.Hostname()
			if host == "127.0.0.1" || host == "localhost" {
				port := u.Port()
				if port != "" {
					return fmt.Sprintf("%s://%s.ihub.localhost:%s/", u.Scheme, id, port)
				}
				return fmt.Sprintf("%s://%s.ihub.localhost/", u.Scheme, id)
			}
		}
	}
	return fmt.Sprintf("/plugins/%s/panel/", id)
}

func effectiveTransport(pref string) string {
	if pref == "tcp" || runtime.GOOS == "windows" {
		return "tcp"
	}
	return "unix"
}

// RunningCount returns the number of currently active plugin processes.
func (m *Manager) RunningCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, rp := range m.running {
		if rp.alive() {
			n++
		}
	}
	return n
}

// Stop terminates a running plugin process immediately.
func (m *Manager) Stop(id string) {
	m.mu.Lock()
	rp := m.running[id]
	delete(m.running, id)
	m.mu.Unlock()
	if rp != nil {
		stopRunningPlugin(rp)
	}
}

// ResolvePanelFile resolves a safe static file inside a plugin's panel directory.
func (m *Manager) ResolvePanelFile(id, rel string) (string, error) {
	d, ok := m.find(id)
	if !ok {
		return "", ErrNotFound
	}
	if d.manifest.Panel == "" {
		return "", ErrNoPanel
	}
	panelRoot, err := resolveSafeSubpath(d.dir, d.manifest.Panel)
	if err != nil {
		return "", err
	}
	cleaned := strings.TrimLeft(strings.TrimSpace(rel), "/")
	if cleaned == "" {
		cleaned = "index.html"
	}
	target, err := resolveSafeSubpath(panelRoot, cleaned)
	if err != nil {
		return "", err
	}
	if st, err := os.Stat(target); err == nil && st.IsDir() {
		target = filepath.Join(target, "index.html")
	}
	if _, err := os.Stat(target); err != nil {
		return "", ErrNotFound
	}
	return target, nil
}

func isExternalIconURI(raw string) bool {
	l := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(l, "https://") || strings.HasPrefix(l, "http://") || strings.HasPrefix(l, "data:")
}

func isAllowedIconExt(rel string) bool {
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(rel))) {
	case ".svg", ".png", ".webp", ".jpg", ".jpeg":
		return true
	default:
		return false
	}
}

func iconContentType(rel string) string {
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(rel))) {
	case ".svg":
		return "image/svg+xml; charset=utf-8"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	default:
		return "application/octet-stream"
	}
}

func (m *Manager) resolveAppIconURL(d discoveredPlugin) string {
	raw := strings.TrimSpace(d.manifest.AppIcon)
	if raw != "" {
		if isExternalIconURI(raw) {
			return raw
		}
		if d.dir != "" && isAllowedIconExt(raw) {
			if target, err := resolveSafeSubpath(d.dir, raw); err == nil {
				if st, err := os.Stat(target); err == nil && !st.IsDir() {
					return fmt.Sprintf("/plugins/%s/icon", d.manifest.ID)
				}
			}
		}
	}
	if d.dir != "" {
		if target, err := resolveSafeSubpath(d.dir, "icon.svg"); err == nil {
			if st, err := os.Stat(target); err == nil && !st.IsDir() {
				return fmt.Sprintf("/plugins/%s/icon", d.manifest.ID)
			}
		}
	}
	if _, ok := builtinAppIcon(d.manifest.ID); ok {
		return fmt.Sprintf("/plugins/%s/icon", d.manifest.ID)
	}
	return ""
}

// ResolveAppIcon reads a plugin's app icon asset (explicit app_icon relative file,
// auto-discovered icon.svg in the plugin root, or embedded built-in SVG).
func (m *Manager) ResolveAppIcon(id string) ([]byte, string, error) {
	d, ok := m.find(id)
	if !ok {
		return nil, "", ErrNotFound
	}
	readLocal := func(rel string) ([]byte, string, error) {
		if d.dir == "" || !isAllowedIconExt(rel) {
			return nil, "", ErrNotFound
		}
		target, err := resolveSafeSubpath(d.dir, rel)
		if err != nil {
			return nil, "", err
		}
		st, err := os.Stat(target)
		if err != nil || st.IsDir() {
			return nil, "", ErrNotFound
		}
		if st.Size() > 512*1024 {
			return nil, "", ErrInvalidPath
		}
		data, err := os.ReadFile(target)
		if err != nil {
			return nil, "", err
		}
		return data, iconContentType(rel), nil
	}
	if raw := strings.TrimSpace(d.manifest.AppIcon); raw != "" && !isExternalIconURI(raw) {
		if data, ct, err := readLocal(raw); err == nil {
			return data, ct, nil
		}
	}
	if data, ct, err := readLocal("icon.svg"); err == nil {
		return data, ct, nil
	}
	if data, ok := builtinAppIcon(d.manifest.ID); ok {
		return data, "image/svg+xml; charset=utf-8", nil
	}
	return nil, "", ErrNotFound
}

// ProxyRequest wakes the plugin on demand (with readiness wait) and proxies the HTTP/SSE request.
func (m *Manager) ProxyRequest(w http.ResponseWriter, r *http.Request, id, subPath, locale string) {
	_, proxy, token, err := m.clientAndProxy(r.Context(), id, locale)
	if err != nil {
		status := http.StatusBadGateway
		switch {
		case errors.Is(err, ErrNotFound):
			status = http.StatusNotFound
		case errors.Is(err, ErrDisabled):
			status = http.StatusForbidden
		case errors.Is(err, ErrNoBackend):
			status = http.StatusNotImplemented
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
		return
	}

	cloned := r.Clone(r.Context())
	if !strings.HasPrefix(subPath, "/") {
		subPath = "/" + subPath
	}
	cloned.URL.Path = subPath
	cloned.URL.RawPath = ""
	cloned.Header.Set("X-IHub-Token", token)
	cloned.Header.Set("X-IHub-Locale", locale)
	proxy.ServeHTTP(w, cloned)
}

var reservedHostAPIPrefixes = []string{
	"/api/health",
	"/api/settings",
	"/api/dashboard",
	"/api/wall",
	"/api/tools",
	"/api/commands",
	"/api/plugins",
	"/api/capsules",
	"/api/apps",
	"/api/window",
}

func isReservedHostAPI(path string) bool {
	for _, r := range reservedHostAPIPrefixes {
		if path == r || strings.HasPrefix(path, r+"/") {
			return true
		}
	}
	return false
}

// MatchAPIPrefix finds the first enabled plugin declaring an api_prefixes entry matching reqPath.
func (m *Manager) MatchAPIPrefix(reqPath string) (string, bool) {
	if !strings.HasPrefix(reqPath, "/api/") || isReservedHostAPI(reqPath) {
		return "", false
	}
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	disabled := disabledSet(cfg.Plugins.Disabled)
	for _, d := range m.discover() {
		if disabled[d.manifest.ID] || (len(d.manifest.Command) == 0 && m.effectiveRuntime(d.manifest, cfg.Plugins.Runtime) != "inprocess") {
			continue
		}
		for _, pref := range d.manifest.APIPrefixes {
			p := strings.TrimRight(strings.TrimSpace(pref), "/")
			if !strings.HasPrefix(p, "/api/") || isReservedHostAPI(p) {
				continue
			}
			if reqPath == p || strings.HasPrefix(reqPath, p+"/") {
				return d.manifest.ID, true
			}
		}
	}
	return "", false
}

// GetAllTiles implements Stale-While-Revalidate concurrently across all enabled plugins declaring tiles.
func (m *Manager) GetAllTiles(ctx context.Context, locale string, forceRefresh bool) []TileResult {
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	disabled := disabledSet(cfg.Plugins.Disabled)
	discovered := m.discover()

	eligible := make([]discoveredPlugin, 0, len(discovered))
	for _, d := range discovered {
		if disabled[d.manifest.ID] || len(d.manifest.Tiles) == 0 {
			continue
		}
		if len(d.manifest.Command) == 0 && m.effectiveRuntime(d.manifest, cfg.Plugins.Runtime) != "inprocess" {
			continue
		}
		eligible = append(eligible, d)
	}
	if len(eligible) == 0 {
		return nil
	}

	buckets := make([][]TileResult, len(eligible))
	var wg sync.WaitGroup
	for i, d := range eligible {
		wg.Add(1)
		go func(idx int, plug discoveredPlugin) {
			defer wg.Done()
			buckets[idx] = m.getPluginTiles(ctx, plug, locale, forceRefresh)
		}(i, d)
	}
	wg.Wait()

	var all []TileResult
	for _, b := range buckets {
		all = append(all, b...)
	}
	return all
}

func (m *Manager) getPluginTiles(ctx context.Context, d discoveredPlugin, locale string, forceRefresh bool) []TileResult {
	cachePath := filepath.Join(m.paths.PluginCacheDir(d.manifest.ID), "tiles.json")
	ttl := time.Duration(d.manifest.CacheTTLSeconds) * time.Second

	if !forceRefresh {
		if raw, err := os.ReadFile(cachePath); err == nil {
			var cached cachedTilesFile
			if json.Unmarshal(raw, &cached) == nil && cached.Locale == locale && len(cached.Tiles) > 0 {
				age := time.Since(time.Unix(cached.FetchedAt, 0))
				if age < ttl {
					return cached.Tiles
				}
				// Stale-While-Revalidate: return cached immediately and refresh asynchronously.
				staleCopy := make([]TileResult, len(cached.Tiles))
				copy(staleCopy, cached.Tiles)
				for i := range staleCopy {
					staleCopy[i].Stale = true
				}
				m.triggerAsyncRefresh(d.manifest.ID, locale)
				return staleCopy
			}
		}
	}

	tiles, err := m.refreshPluginTiles(ctx, d.manifest.ID, locale)
	if err != nil {
		return []TileResult{{
			PluginID:  d.manifest.ID,
			TileID:    "error",
			Title:     d.manifest.Name.Resolve(locale, d.manifest.ID),
			Status:    "warn",
			Summary:   err.Error(),
			UpdatedAt: time.Now().Unix(),
			Error:     err.Error(),
		}}
	}
	return tiles
}

func (m *Manager) triggerAsyncRefresh(id, locale string) {
	m.mu.Lock()
	if m.refreshing[id] {
		m.mu.Unlock()
		return
	}
	m.refreshing[id] = true
	m.mu.Unlock()

	go func() {
		defer func() {
			m.mu.Lock()
			delete(m.refreshing, id)
			m.mu.Unlock()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		_, _ = m.refreshPluginTiles(ctx, id, locale)
	}()
}

func (m *Manager) refreshPluginTiles(ctx context.Context, id, locale string) ([]TileResult, error) {
	d, ok := m.find(id)
	if !ok {
		return nil, ErrNotFound
	}
	client, _, token, err := m.clientAndProxy(ctx, id, locale)
	if err != nil {
		return nil, err
	}

	now := time.Now().Unix()
	results := make([]TileResult, 0, len(d.manifest.Tiles))
	for _, spec := range d.manifest.Tiles {
		tilePath := spec.Path
		if !strings.HasPrefix(tilePath, "/") {
			tilePath = "/" + tilePath
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://plugin.local"+tilePath, nil)
		if err != nil {
			continue
		}
		req.Header.Set("X-IHub-Token", token)
		req.Header.Set("X-IHub-Locale", locale)
		resp, err := client.Do(req)
		if err != nil {
			results = append(results, TileResult{
				PluginID:  id,
				TileID:    spec.ID,
				Title:     spec.Title.Resolve(locale, spec.ID),
				Status:    "warn",
				Summary:   err.Error(),
				UpdatedAt: now,
				Error:     err.Error(),
			})
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
		_ = resp.Body.Close()

		if resp.StatusCode >= 400 {
			errMsg := fmt.Sprintf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
			results = append(results, TileResult{
				PluginID:  id,
				TileID:    spec.ID,
				Title:     spec.Title.Resolve(locale, spec.ID),
				Status:    "warn",
				Summary:   errMsg,
				UpdatedAt: now,
				Error:     errMsg,
			})
			continue
		}

		type wireTile struct {
			ID          string           `json:"id"`
			Title       string           `json:"title"`
			Status      string           `json:"status"`
			Summary     string           `json:"summary"`
			Href        string           `json:"href"`
			Zone        string           `json:"zone"`
			Order       int              `json:"order"`
			StaleAfter  int              `json:"stale_after"`
			Source      string           `json:"source"`
			Icon        string           `json:"icon"`
			Variant     string           `json:"variant"`
			Abbr        string           `json:"abbr"`
			MaxBlocks   int              `json:"max_blocks"`
			Detail      []TileDetailItem `json:"detail"`
			Blocks      []TileBlock      `json:"blocks"`
			Embed       *TileEmbed       `json:"embed"`
			SourceError *TileSourceError `json:"source_error"`
			UpdatedAt   int64            `json:"updated_at"`
			Data        any              `json:"data"`
		}
		var batch struct {
			Cells []wireTile `json:"cells"`
		}
		toResult := func(p wireTile, fallbackTileID, fallbackTitle string) TileResult {
			status := p.Status
			if status != "warn" && status != "alert" {
				status = "ok"
			}
			title := p.Title
			if title == "" {
				title = fallbackTitle
			}
			upd := p.UpdatedAt
			if upd <= 0 {
				upd = now
			}
			tileID := fallbackTileID
			if p.ID != "" {
				tileID = p.ID
			}
			res := TileResult{
				PluginID:    id,
				TileID:      tileID,
				ID:          p.ID,
				Title:       title,
				Status:      status,
				Summary:     p.Summary,
				Href:        p.Href,
				Zone:        p.Zone,
				Order:       p.Order,
				StaleAfter:  p.StaleAfter,
				Source:      p.Source,
				Icon:        p.Icon,
				Variant:     p.Variant,
				Abbr:        p.Abbr,
				MaxBlocks:   p.MaxBlocks,
				Detail:      p.Detail,
				Blocks:      p.Blocks,
				Embed:       p.Embed,
				SourceError: p.SourceError,
				Data:        p.Data,
				UpdatedAt:   upd,
			}
			if p.SourceError != nil && p.SourceError.Message != "" {
				res.Error = p.SourceError.Message
			}
			return res
		}

		if json.Unmarshal(body, &batch) == nil && batch.Cells != nil {
			for i, cell := range batch.Cells {
				fbID := fmt.Sprintf("%s.%d", spec.ID, i)
				results = append(results, toResult(cell, fbID, spec.Title.Resolve(locale, fbID)))
			}
			continue
		}

		var single wireTile
		_ = json.Unmarshal(body, &single)
		results = append(results, toResult(single, spec.ID, spec.Title.Resolve(locale, spec.ID)))
	}

	cachePath := filepath.Join(m.paths.PluginCacheDir(id), "tiles.json")
	if raw, err := json.MarshalIndent(cachedTilesFile{
		FetchedAt: now,
		Locale:    locale,
		Tiles:     results,
	}, "", "  "); err == nil {
		_ = config.WriteFileAtomic(cachePath, raw, 0o644)
	}
	return results, nil
}

func (m *Manager) ensureRunning(ctx context.Context, id, locale string) (*runningPlugin, error) {
	d, ok := m.find(id)
	if !ok {
		return nil, ErrNotFound
	}
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	if disabledSet(cfg.Plugins.Disabled)[id] {
		return nil, ErrDisabled
	}
	if len(d.manifest.Command) == 0 {
		return nil, ErrNoBackend
	}

	for {
		m.mu.Lock()
		if rp, exists := m.running[id]; exists && rp.alive() {
			m.mu.Unlock()
			rp.touch()
			return rp, nil
		}
		if waitCh, busy := m.starting[id]; busy {
			m.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		waitCh := make(chan struct{})
		m.starting[id] = waitCh
		m.mu.Unlock()

		rp, err := m.spawnPlugin(ctx, d, cfg, locale)

		m.mu.Lock()
		delete(m.starting, id)
		if err == nil {
			m.running[id] = rp
		}
		close(waitCh)
		m.mu.Unlock()

		return rp, err
	}
}

func (m *Manager) spawnPlugin(ctx context.Context, d discoveredPlugin, cfg config.Config, locale string) (*runningPlugin, error) {
	if err := m.paths.EnsureLayout(); err != nil {
		return nil, err
	}
	dataDir := m.paths.PluginDataDir(d.manifest.ID)
	cacheDir := m.paths.PluginCacheDir(d.manifest.ID)
	_ = os.MkdirAll(dataDir, 0o755)
	_ = os.MkdirAll(cacheDir, 0o755)

	token, err := randomToken()
	if err != nil {
		return nil, err
	}

	mode := effectiveTransport(d.manifest.Transport)
	socketPath := ""
	listenURI := "tcp://127.0.0.1:0"
	if mode == "unix" {
		socketPath = m.resolveSocketPath(d.manifest.ID)
		_ = os.Remove(socketPath)
		listenURI = "unix://" + socketPath
	}

	cmdArgs := d.manifest.Command
	exe := cmdArgs[0]
	if strings.HasPrefix(exe, "./") || strings.HasPrefix(exe, "../") {
		exe = filepath.Join(d.dir, exe)
	}
	cmd := exec.Command(exe, cmdArgs[1:]...)
	cmd.Dir = d.dir

	env := os.Environ()
	for k, v := range config.LoadEnv(m.paths.EnvFile) {
		env = append(env, k+"="+v)
	}
	env = append(env,
		"IHUB_PLUGIN_ID="+d.manifest.ID,
		"IHUB_PLUGIN_DIR="+d.dir,
		"IHUB_DATA_DIR="+dataDir,
		"IHUB_CACHE_DIR="+cacheDir,
		"IHUB_LISTEN="+listenURI,
		"IHUB_TOKEN="+token,
		"IHUB_LOCALE="+locale,
		"IHUB_HOST_PID="+strconv.Itoa(os.Getpid()),
	)
	cmd.Env = env

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &limitedWriter{buf: &stderrBuf, max: 4096}

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start plugin %q: %w", d.manifest.ID, err)
	}

	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		if socketPath != "" {
			_ = os.Remove(socketPath)
		}
		close(done)
	}()

	var network, address string
	if mode == "tcp" {
		addrCh := make(chan string, 1)
		errCh := make(chan error, 1)
		go func() {
			sc := bufio.NewScanner(stdoutPipe)
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if !strings.HasPrefix(line, "{") {
					continue
				}
				var hs struct {
					Addr string `json:"addr"`
				}
				if json.Unmarshal([]byte(line), &hs) == nil && strings.HasPrefix(hs.Addr, "127.0.0.1:") {
					addrCh <- hs.Addr
					// Drain remaining stdout so the plugin never blocks on writes.
					_, _ = io.Copy(io.Discard, stdoutPipe)
					return
				}
			}
			errCh <- fmt.Errorf("plugin %q exited before sending TCP handshake", d.manifest.ID)
		}()

		select {
		case addr := <-addrCh:
			network = "tcp"
			address = addr
		case e := <-errCh:
			_ = cmd.Process.Kill()
			return nil, e
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			return nil, fmt.Errorf("plugin %q TCP handshake timed out", d.manifest.ID)
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			return nil, ctx.Err()
		}
	} else {
		go func() { _, _ = io.Copy(io.Discard, stdoutPipe) }()
		network = "unix"
		address = socketPath
	}

	transport := &http.Transport{
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(dialCtx, network, address)
		},
		MaxIdleConns:       16,
		IdleConnTimeout:    30 * time.Second,
		DisableCompression: false,
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   25 * time.Second,
	}

	// Wait for plugin HTTP server readiness (avoids cold-start 502).
	if err := waitReady(ctx, client, token, done); err != nil {
		_ = cmd.Process.Kill()
		if detail := strings.TrimSpace(stderrBuf.String()); detail != "" {
			return nil, fmt.Errorf("plugin %q failed readiness check: %w (%s)", d.manifest.ID, err, detail)
		}
		return nil, fmt.Errorf("plugin %q failed readiness check: %w", d.manifest.ID, err)
	}

	if socketPath != "" {
		_ = os.Chmod(socketPath, 0o600)
	}

	targetURL, _ := url.Parse("http://plugin.local")
	proxy := httputil.NewSingleHostReverseProxy(targetURL)
	proxy.Transport = transport
	proxy.FlushInterval = -1 // Enable immediate flushing for SSE streams.

	idleSecs := d.manifest.IdleTimeoutSeconds
	if idleSecs <= 0 {
		idleSecs = cfg.Plugins.DefaultIdleSeconds
	}
	if idleSecs <= 0 {
		idleSecs = 120
	}

	return &runningPlugin{
		id:         d.manifest.ID,
		cmd:        cmd,
		token:      token,
		network:    network,
		address:    address,
		transport:  transport,
		client:     client,
		proxy:      proxy,
		idleAfter:  time.Duration(idleSecs) * time.Second,
		lastUsed:   time.Now(),
		done:       done,
		socketPath: socketPath,
	}, nil
}

func waitReady(ctx context.Context, client *http.Client, token string, done <-chan struct{}) error {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			return errors.New("process exited prematurely")
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://plugin.local/health", nil)
		if err == nil {
			req.Header.Set("X-IHub-Token", token)
			resp, err := client.Do(req)
			if err == nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode < 500 {
					return nil
				}
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	return errors.New("readiness timeout (5s)")
}

func stopRunningPlugin(rp *runningPlugin) {
	if rp == nil || rp.cmd == nil || rp.cmd.Process == nil {
		return
	}
	rp.transport.CloseIdleConnections()
	_ = rp.cmd.Process.Signal(os.Interrupt)
	select {
	case <-rp.done:
	case <-time.After(1500 * time.Millisecond):
		_ = rp.cmd.Process.Kill()
		select {
		case <-rp.done:
		case <-time.After(500 * time.Millisecond):
		}
	}
	if rp.socketPath != "" {
		_ = os.Remove(rp.socketPath)
	}
}

func randomToken() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func disabledSet(list []string) map[string]bool {
	m := make(map[string]bool, len(list))
	for _, id := range list {
		m[id] = true
	}
	return m
}

// resolveSocketPath keeps the UDS path within macOS/BSD's 104-byte sun_path limit.
func (m *Manager) resolveSocketPath(id string) string {
	name := id
	if m.socketSuffix != "" {
		name = id + "-" + m.socketSuffix
	}
	preferred := m.paths.PluginSocketPath(name)
	if len(preferred) <= 96 {
		return preferred
	}
	sum := sha256.Sum256([]byte(m.paths.Root))
	shortDir := filepath.Join("/tmp", "ihub-"+hex.EncodeToString(sum[:4]))
	_ = os.MkdirAll(shortDir, 0o700)
	return filepath.Join(shortDir, name+".sock")
}

type limitedWriter struct {
	mu  sync.Mutex
	buf *bytes.Buffer
	max int
}

func (lw *limitedWriter) Write(p []byte) (int, error) {
	lw.mu.Lock()
	defer lw.mu.Unlock()
	rem := lw.max - lw.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = lw.buf.Write(p[:rem])
		} else {
			_, _ = lw.buf.Write(p)
		}
	}
	return len(p), nil
}
