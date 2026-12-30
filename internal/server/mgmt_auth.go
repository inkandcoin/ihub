package server

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/internal/plugin"
)

const (
	managementTokenHeader = "X-IHub-Management-Token"
	tokenFileName         = "management_token"
)

var mgmtTokenMu sync.Mutex

// ManagementTokenFile returns the on-disk location of the management credential.
func ManagementTokenFile(paths config.Paths) string {
	return filepath.Join(paths.StateDir, tokenFileName)
}

// EnsureManagementToken loads the host management token from state/, creating it
// atomically with 0600 permissions on first use. If IHUB_MANAGEMENT_TOKEN is set,
// that value takes precedence (useful for automation).
func EnsureManagementToken(paths config.Paths) (string, error) {
	if env := strings.TrimSpace(os.Getenv("IHUB_MANAGEMENT_TOKEN")); len(env) >= 16 {
		return env, nil
	}
	mgmtTokenMu.Lock()
	defer mgmtTokenMu.Unlock()

	p := ManagementTokenFile(paths)
	if data, err := os.ReadFile(p); err == nil {
		if tok := strings.TrimSpace(string(data)); len(tok) >= 32 {
			_ = os.Chmod(p, 0o600)
			return tok, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	tok := hex.EncodeToString(buf)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return tok, nil
}

func localeForRequest(r *http.Request, paths config.Paths) string {
	cfg, _, _ := config.LoadFrom(paths.ConfigFile)
	q := r.URL.Query().Get("locale")
	if q == "" {
		q = r.Header.Get("X-IHub-Locale")
	}
	return i18n.ResolveLocale(q, cfg.Locale)
}

// requestOriginAllowed enforces strict same-origin Fetch Metadata and Origin/Referer checks.
// It is safe against plugin origins (*.plugins.localhost), cross-site forms, and Referer spoofing tricks.
func requestOriginAllowed(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		if origin == "null" || strings.Contains(origin, " ") {
			return false
		}
		u, err := url.Parse(origin)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return false
		}
		if !strings.EqualFold(u.Host, r.Host) {
			return false
		}
	}

	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))) {
	case "", "same-origin", "none":
	default:
		return false
	}

	ref := strings.ToLower(r.Header.Get("Referer"))
	if ref == "" {
		return true
	}
	for _, bad := range []string{"/capsules/", "/plugins/", ".plugins.localhost"} {
		if strings.Contains(ref, bad) {
			return false
		}
	}
	u, err := url.Parse(ref)
	if err != nil {
		return false
	}
	if u.Host != "" && !strings.EqualFold(u.Host, r.Host) {
		return false
	}
	return true
}

func isLoopbackRemote(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	return ip != nil && ip.IsLoopback()
}

func extractBearerOrToken(r *http.Request) string {
	if tok := strings.TrimSpace(r.Header.Get(managementTokenHeader)); tok != "" {
		return tok
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

// withManagementAuth requires a valid management token on top of origin/fetch checks.
func withManagementAuth(deps Dependencies, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !requestOriginAllowed(r) {
			cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
			locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "code": "origin_denied", "error": i18n.T(locale, "err.origin_denied")})
			return
		}
		expected, err := EnsureManagementToken(deps.Paths)
		got := extractBearerOrToken(r)
		if err != nil || got == "" || subtle.ConstantTimeCompare([]byte(expected), []byte(got)) != 1 {
			locale := localeForRequest(r, deps.Paths)
			w.Header().Set("WWW-Authenticate", `Bearer realm="ihub-management"`)
			writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "code": "management_auth_required", "error": i18n.T(locale, "err.mgmt_auth_required")})
			return
		}
		next(w, r)
	}
}

func handleAuthBootstrap(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemote(r.RemoteAddr) || !requestOriginAllowed(r) {
			locale := localeForRequest(r, deps.Paths)
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "code": "bootstrap_denied", "error": i18n.T(locale, "err.mgmt_bootstrap_denied")})
			return
		}
		tok, err := EnsureManagementToken(deps.Paths)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "token": tok})
	}
}

func PluginInstallMessage(locale string, mf plugin.Manifest, rep plugin.InstallReport) string {
	switch rep.Method {
	case "release":
		key := "plugin.installed.release_unverified"
		if rep.ChecksumVerified {
			key = "plugin.installed.release_verified"
		}
		return i18n.T(locale, key, mf.ID, mf.Version, rep.Asset)
	default:
		src := rep.Source
		if strings.TrimSpace(src) == "" {
			src = "local"
		}
		return i18n.T(locale, "plugin.installed.git_clone", mf.ID, mf.Version, src)
	}
}

func handlePluginInstall(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		locale := localeForRequest(r, deps.Paths)
		var body struct {
			Source    string `json:"source"`
			Subdir    string `json:"subdir"`
			Force     bool   `json:"force"`
			Confirmed bool   `json:"confirmed"`
			Mode      string `json:"mode"`
			Ref       string `json:"ref"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.bad_json")})
			return
		}
		if strings.TrimSpace(body.Source) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.source_required")})
			return
		}
		if !body.Confirmed {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "code": "confirmation_required", "error": i18n.T(locale, "err.confirm_required")})
			return
		}
		mf, rep, err := deps.Plugins.InstallWithOptions(plugin.InstallOptions{
			Source: body.Source,
			Subdir: body.Subdir,
			Force:  body.Force,
			Mode:   body.Mode,
			Ref:    body.Ref,
		})
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                true,
			"plugin":            map[string]any{"id": mf.ID, "name": mf.Name, "version": mf.Version},
			"install":           rep,
			"install_method":    rep.Method,
			"asset":             rep.Asset,
			"checksum_verified": rep.ChecksumVerified,
			"message":           PluginInstallMessage(locale, mf, rep),
		})
	}
}

func handlePluginCatalog(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		locale := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
		zh := strings.HasPrefix(strings.ToLower(locale), "zh")
		entries, err := deps.Plugins.FetchCatalog(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		installedMap := map[string]plugin.Info{}
		for _, info := range deps.Plugins.List(locale, requestBaseURL(r)) {
			installedMap[info.ID] = info
		}
		type catalogItem struct {
			ID           string `json:"id"`
			Name         string `json:"name"`
			Description  string `json:"description"`
			Repo         string `json:"repo"`
			Subdir       string `json:"subdir,omitempty"`
			Ref          string `json:"ref"`
			Version      string `json:"version"`
			Installed    bool   `json:"installed"`
			InstalledVer string `json:"installed_version,omitempty"`
			Enabled      bool   `json:"enabled"`
			Builtin      bool   `json:"builtin"`
		}
		items := make([]catalogItem, 0, len(entries))
		for _, e := range entries {
			name, desc := e.Name, e.Description
			if zh {
				if e.NameZH != "" {
					name = e.NameZH
				}
				if e.DescriptionZH != "" {
					desc = e.DescriptionZH
				}
			}
			info, has := installedMap[e.ID]
			items = append(items, catalogItem{
				ID:           e.ID,
				Name:         name,
				Description:  desc,
				Repo:         e.Repo,
				Subdir:       e.Subdir,
				Ref:          e.Ref,
				Version:      e.Version,
				Installed:    has,
				InstalledVer: info.Version,
				Enabled:      has && info.Enabled,
				Builtin:      has && !info.InstalledExternal,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": len(items), "plugins": items})
	}
}

func handlePluginRemove(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		locale := localeForRequest(r, deps.Paths)
		var body struct {
			ID        string `json:"id"`
			Confirmed bool   `json:"confirmed"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil || strings.TrimSpace(body.ID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.id_required")})
			return
		}
		if !body.Confirmed {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "code": "confirmation_required", "error": i18n.T(locale, "err.confirm_required")})
			return
		}
		removed, err := deps.Plugins.Remove(strings.TrimSpace(body.ID))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !removed {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": i18n.T(locale, "err.plugin_not_installed_external", body.ID)})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": body.ID, "message": i18n.T(locale, "cli.plugin.removed", body.ID)})
	}
}

func handlePluginEnable(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		locale := localeForRequest(r, deps.Paths)
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil || body.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "enabled (bool) is required"})
			return
		}
		id := r.PathValue("id")
		if err := deps.Plugins.SetEnabled(id, *body.Enabled); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		msgKey := "cli.plugin.disabled"
		if *body.Enabled {
			msgKey = "cli.plugin.enabled"
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "enabled": *body.Enabled, "message": i18n.T(locale, msgKey, id)})
	}
}

// apiPluginProxyWriter hardens plugin-contributed responses served under main-origin /api/:
// HTML can never run scripts or share the host origin, and MIME sniffing is disabled.
type apiPluginProxyWriter struct {
	http.ResponseWriter
	wroteHeader bool
}

func (w *apiPluginProxyWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	ct := strings.ToLower(h.Get("Content-Type"))
	if strings.HasPrefix(ct, "text/html") || strings.Contains(ct, "application/xhtml") {
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *apiPluginProxyWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

func (w *apiPluginProxyWriter) Flush() {
	_ = http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *apiPluginProxyWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
