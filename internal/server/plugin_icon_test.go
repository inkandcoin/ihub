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

func TestPluginIconEndpointAndAutoDiscovery(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	// Install a synthetic external plugin with auto-discovered icon.svg (no app_icon in manifest).
	autoDir := filepath.Join(paths.PluginsDir, "demo-auto")
	if err := os.MkdirAll(autoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(autoDir, "manifest.json"), []byte(`{
		"id": "demo-auto",
		"version": "0.1.0",
		"name": "Demo Auto",
		"icon": "star",
		"command": ["./demo-auto"]
	}`), 0o644); err != nil {
		t.Fatal(err)
	}
	const sampleSVG = `<svg viewBox="0 0 64 64" width="64" height="64"><rect x="2" y="2" width="60" height="60" rx="14" fill="#1C3B57"/></svg>`
	if err := os.WriteFile(filepath.Join(autoDir, "icon.svg"), []byte(sampleSVG), 0o644); err != nil {
		t.Fatal(err)
	}

	// Install a synthetic external plugin with explicit nested app_icon path.
	explicitDir := filepath.Join(paths.PluginsDir, "demo-explicit")
	if err := os.MkdirAll(filepath.Join(explicitDir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(explicitDir, "manifest.json"), []byte(`{
		"id": "demo-explicit",
		"version": "0.1.0",
		"name": "Demo Explicit",
		"icon": "coins",
		"app_icon": "assets/badge.svg",
		"command": ["./demo-explicit"]
	}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(explicitDir, "assets", "badge.svg"), []byte(sampleSVG), 0o644); err != nil {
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
	get := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "127.0.0.1:53000"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Built-in plugin embedded SVG icon + security headers.
	for _, id := range []string{"clipboard", "links", "services", "httpjson", "rss", "vitals"} {
		rec := get("/plugins/" + id + "/icon")
		if rec.Code != http.StatusOK {
			t.Fatalf("builtin %s icon status = %d, want 200", id, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "image/svg+xml") {
			t.Fatalf("builtin %s Content-Type = %q, want image/svg+xml", id, ct)
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("builtin %s X-Content-Type-Options = %q, want nosniff", id, got)
		}
		if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") {
			t.Fatalf("builtin %s CSP = %q, want default-src 'none'", id, csp)
		}
		if !strings.Contains(rec.Body.String(), "<svg") {
			t.Fatalf("builtin %s body missing <svg", id)
		}
	}

	// 2. External plugin auto-discovered icon.svg & explicit nested app_icon.
	for _, id := range []string{"demo-auto", "demo-explicit"} {
		rec := get("/plugins/" + id + "/icon")
		if rec.Code != http.StatusOK {
			t.Fatalf("external %s icon status = %d, want 200", id, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "#1C3B57") {
			t.Fatalf("external %s icon body mismatch: %s", id, rec.Body.String())
		}
	}

	// 3. /api/tools exposes app_icon URLs for built-in and external plugins.
	toolsRec := get("/api/tools")
	if toolsRec.Code != http.StatusOK {
		t.Fatalf("/api/tools status = %d, want 200", toolsRec.Code)
	}
	var toolsResp struct {
		Tools []ToolEntry `json:"tools"`
	}
	if err := json.Unmarshal(toolsRec.Body.Bytes(), &toolsResp); err != nil {
		t.Fatalf("unmarshal /api/tools: %v", err)
	}
	byID := make(map[string]ToolEntry, len(toolsResp.Tools))
	for _, entry := range toolsResp.Tools {
		byID[entry.ID] = entry
	}
	for _, id := range []string{"vitals", "httpjson", "demo-auto", "demo-explicit"} {
		entry, ok := byID[id]
		if !ok {
			t.Fatalf("/api/tools missing %q", id)
		}
		wantURL := "/plugins/" + id + "/icon"
		if entry.AppIcon != wantURL {
			t.Fatalf("/api/tools %s app_icon = %q, want %q", id, entry.AppIcon, wantURL)
		}
	}
	if byID["httpjson"].Icon != "braces" {
		t.Fatalf("httpjson monochrome icon = %q, want braces", byID["httpjson"].Icon)
	}

	// 4. Unknown plugin returns 404.
	if rec := get("/plugins/no-such-plugin/icon"); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown plugin icon status = %d, want 404", rec.Code)
	}
}

func TestManifestAppIconValidation(t *testing.T) {
	badCases := []string{
		"../secret.svg",
		"/etc/passwd.svg",
		"icon.html",
		"javascript:alert(1)",
	}
	for _, bad := range badCases {
		dir := t.TempDir()
		raw := `{"id":"bad-icon","version":"0.1.0","name":"Bad","app_icon":"` + bad + `","command":["./x"]}`
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(raw), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := plugin.LoadManifest(dir); err == nil {
			t.Fatalf("LoadManifest accepted invalid app_icon %q, want error", bad)
		}
	}
}
