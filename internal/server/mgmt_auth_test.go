package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func newMgmtTestHandler(t *testing.T) (http.Handler, config.Paths, *plugin.Manager) {
	t.Helper()
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	plugMgr := plugin.NewManager(paths)
	t.Cleanup(plugMgr.Close)
	h := NewHandler(Dependencies{
		Mode:     "test",
		Paths:    paths,
		Wall:     wall.NewStore(paths),
		Capsules: capsule.NewStore(paths.CapsulesDir),
		Plugins:  plugMgr,
	})
	return h, paths, plugMgr
}

func TestManagementTokenStorage(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("IHUB_CONFIG_DIR", dir)
	paths := config.ResolvePathsFrom(dir)
	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}
	if len(tok) != 64 {
		t.Fatalf("expected 64-char hex token, got %d", len(tok))
	}
	fi, err := os.Stat(ManagementTokenFile(paths))
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms, got %o", fi.Mode().Perm())
	}
	tok2, err := EnsureManagementToken(paths)
	if err != nil || tok != tok2 {
		t.Fatalf("token not stable: %v %v", err, tok2)
	}
}

func TestAuthBootstrapAndOriginChecks(t *testing.T) {
	h, paths, _ := newMgmtTestHandler(t)
	wantTok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}

	do := func(remoteAddr string, headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8790/api/auth/bootstrap", nil)
		if remoteAddr != "" {
			req.RemoteAddr = remoteAddr
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	ok := do("127.0.0.1:50000", map[string]string{
		"Origin":         "http://127.0.0.1:8790",
		"Sec-Fetch-Site": "same-origin",
	})
	if ok.Code != http.StatusOK {
		t.Fatalf("loopback bootstrap failed: %d %s", ok.Code, ok.Body.String())
	}
	var parsed struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(ok.Body.Bytes(), &parsed); err != nil || parsed.Token != wantTok {
		t.Fatalf("unexpected bootstrap token: %v %q", err, parsed.Token)
	}

	// No Origin and no Sec-Fetch-Site from loopback curl also allowed.
	if rec := do("127.0.0.1:50001", nil); rec.Code != http.StatusOK {
		t.Fatalf("loopback curl-style bootstrap denied: %d", rec.Code)
	}

	denied := []struct {
		name   string
		remote string
		hdr    map[string]string
	}{
		{"non-loopback LAN client", "192.168.31.20:45678", map[string]string{"Origin": "http://127.0.0.1:8790"}},
		{"non-loopback tailscale client", "100.64.0.2:45678", nil},
		{"cross origin", "127.0.0.1:50002", map[string]string{"Origin": "https://evil.com", "Sec-Fetch-Site": "cross-site"}},
		{"plugin subdomain origin", "127.0.0.1:50003", map[string]string{"Origin": "http://evil.plugins.localhost:8790"}},
		{"null origin", "127.0.0.1:50004", map[string]string{"Origin": "null"}},
		{"sec-fetch-site cross-site", "127.0.0.1:50005", map[string]string{"Sec-Fetch-Site": "cross-site"}},
		{"sec-fetch-site same-site", "127.0.0.1:50006", map[string]string{"Sec-Fetch-Site": "same-site"}},
		{"plugin path referer", "127.0.0.1:50007", map[string]string{"Referer": "http://127.0.0.1:8790/plugins/evil/panel/index.html"}},
		{"capsule referer", "127.0.0.1:50008", map[string]string{"Referer": "http://127.0.0.1:8790/capsules/a.html"}},
		{"cross-site referer", "127.0.0.1:50009", map[string]string{"Referer": "https://evil.com/page"}},
	}
	for _, tc := range denied {
		rec := do(tc.remote, tc.hdr)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s: expected 403, got %d (%s)", tc.name, rec.Code, rec.Body.String())
		}
	}
}

func TestPluginManagementHTTPAuthFlow(t *testing.T) {
	h, paths, _ := newMgmtTestHandler(t)
	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}

	// Build a minimal external plugin directory in temp space.
	srcDir := filepath.Join(t.TempDir(), "fake-src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"id":"fake-mgmt-test","name":"Fake Mgmt Test","version":"1.0.0","command":["./fake"],"transport":"tcp","api_prefixes":["/api/fake"]}`
	if err := os.WriteFile(filepath.Join(srcDir, "manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "fake"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	call := func(method, path string, body string, headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8790"+path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:51000"
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	authHdr := func(extra map[string]string) map[string]string {
		m := map[string]string{
			"Origin":                    "http://127.0.0.1:8790",
			"Sec-Fetch-Site":            "same-origin",
			"Content-Type":              "application/json",
			managementTokenHeader:       tok,
			"X-IHub-Management-Token-2": "",
		}
		for k, v := range extra {
			if v == "" {
				delete(m, k)
			} else {
				m[k] = v
			}
		}
		return m
	}
	installBody := `{"source":` + `"` + srcDir + `"` + `,"force":true,"confirmed":true}`

	// 1. Install without token -> 401
	rec := call(http.MethodPost, "/api/plugins/install", installBody, authHdr(map[string]string{managementTokenHeader: ""}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d %s", rec.Code, rec.Body.String())
	}

	// 2. Install with wrong token -> 401
	rec = call(http.MethodPost, "/api/plugins/install", installBody, authHdr(map[string]string{managementTokenHeader: "wrong-token-012345678901234567890123"}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong token, got %d", rec.Code)
	}

	// 3. Valid token but cross-origin -> 403
	rec = call(http.MethodPost, "/api/plugins/install", installBody, authHdr(map[string]string{"Origin": "https://evil.com", "Sec-Fetch-Site": "cross-site"}))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 cross-origin even with token, got %d", rec.Code)
	}

	// 4. Valid token without confirmed:true -> 400
	rec = call(http.MethodPost, "/api/plugins/install", `{"source":"`+srcDir+`"}`, authHdr(nil))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "confirmation_required") {
		t.Fatalf("expected confirmation_required 400, got %d %s", rec.Code, rec.Body.String())
	}

	// 5. Full install with token + confirmation -> 200
	rec = call(http.MethodPost, "/api/plugins/install", installBody, authHdr(nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("install failed: %d %s", rec.Code, rec.Body.String())
	}
	fi, err := os.Stat(filepath.Join(paths.PluginsDir, "fake-mgmt-test", "fake"))
	if err != nil || fi.Mode()&0o111 == 0 {
		t.Fatalf("installed binary missing or not executable: %v", err)
	}
	listRec := call(http.MethodGet, "/api/plugins?locale=zh-CN", "", nil)
	if listRec.Code != http.StatusOK || !strings.Contains(listRec.Body.String(), `"installed_external":true`) {
		t.Fatalf("installed plugin not listed as external: %d", listRec.Code)
	}

	// 6. Enable/disable over HTTP with token
	rec = call(http.MethodPost, "/api/plugins/fake-mgmt-test/enable", `{"enabled":false}`, authHdr(nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"enabled":false`) {
		t.Fatalf("disable failed: %d %s", rec.Code, rec.Body.String())
	}

	// 7. PUT /api/settings requires management token too
	rec = call(http.MethodPut, "/api/settings", `{"theme":"dark"}`, authHdr(map[string]string{managementTokenHeader: ""}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on PUT settings without token, got %d", rec.Code)
	}
	rec = call(http.MethodPut, "/api/settings", `{"theme":"dark"}`, authHdr(nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT settings with token failed: %d %s", rec.Code, rec.Body.String())
	}

	// 8. Remove requires confirmation + token
	rec = call(http.MethodPost, "/api/plugins/remove", `{"id":"fake-mgmt-test"}`, authHdr(nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("remove without confirmation expected 400, got %d", rec.Code)
	}
	rec = call(http.MethodPost, "/api/plugins/remove", `{"id":"fake-mgmt-test","confirmed":true}`, authHdr(nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(paths.PluginsDir, "fake-mgmt-test")); !os.IsNotExist(err) {
		t.Fatalf("plugin dir still present after remove: %v", err)
	}
	// Removing non-external / already removed plugin -> 404
	rec = call(http.MethodPost, "/api/plugins/remove", `{"id":"fake-mgmt-test","confirmed":true}`, authHdr(nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on second remove, got %d", rec.Code)
	}

	// 9. Non-JSON garbage body handled cleanly
	rec = call(http.MethodPost, "/api/plugins/install", `{bad`, authHdr(nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on bad JSON, got %d", rec.Code)
	}
}

func TestAPIPluginProxyHTMLSandboxWriter(t *testing.T) {
	rec := httptest.NewRecorder()
	w := &apiPluginProxyWriter{ResponseWriter: rec}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("<html></html>"))
	if got := rec.Header().Get("Content-Security-Policy"); got != "sandbox; default-src 'none'" {
		t.Fatalf("expected sandbox CSP on proxied HTML, got %q", got)
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("expected nosniff header")
	}

	rec2 := httptest.NewRecorder()
	w2 := &apiPluginProxyWriter{ResponseWriter: rec2}
	w2.Header().Set("Content-Type", "application/json")
	_, _ = w2.Write([]byte(`{"ok":true}`))
	if rec2.Header().Get("Content-Security-Policy") != "" || rec2.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected JSON proxy headers: %v", rec2.Header())
	}
}
