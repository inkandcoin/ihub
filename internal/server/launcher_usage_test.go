package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestLauncherUsageAndToolsAccepts(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	// Create a minimal plugin declaring launcher.accepts so /api/tools publishes it.
	pdir := filepath.Join(paths.PluginsDir, "jsonbox")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := `{"id":"jsonbox","version":"0.1.0","name":{"en":"JSON Box","zh-CN":"JSON 盒"},"launcher":{"accepts":["json","url"]}}`
	if err := os.WriteFile(filepath.Join(pdir, "manifest.json"), []byte(mf), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := plugin.NewManager(paths)
	defer mgr.Close()
	h := NewHandler(Dependencies{
		Paths:   paths,
		Wall:    wall.NewStore(paths),
		Plugins: mgr,
		Mode:    "test",
	})

	// 1. /api/tools exposes launcher.accepts
	recTools := httptest.NewRecorder()
	h.ServeHTTP(recTools, httptest.NewRequest(http.MethodGet, "/api/tools", nil))
	if recTools.Code != http.StatusOK {
		t.Fatalf("/api/tools status=%d body=%s", recTools.Code, recTools.Body.String())
	}
	var toolsResp struct {
		OK    bool        `json:"ok"`
		Tools []ToolEntry `json:"tools"`
	}
	if err := json.Unmarshal(recTools.Body.Bytes(), &toolsResp); err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, tl := range toolsResp.Tools {
		if tl.ID == "jsonbox" {
			found = true
			if len(tl.Accepts) != 2 || tl.Accepts[0] != "json" || tl.Accepts[1] != "url" {
				t.Fatalf("unexpected accepts on /api/tools: %+v", tl.Accepts)
			}
		}
	}
	if !found {
		t.Fatalf("expected jsonbox in /api/tools")
	}

	// 2. POST /api/launcher/usage/hit requires management token
	recNoAuth := httptest.NewRecorder()
	h.ServeHTTP(recNoAuth, httptest.NewRequest(http.MethodPost, "/api/launcher/usage/hit", strings.NewReader(`{"key":"tool:jsonbox"}`)))
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", recNoAuth.Code)
	}

	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}
	reqHit := httptest.NewRequest(http.MethodPost, "/api/launcher/usage/hit", strings.NewReader(`{"key":"tool:jsonbox"}`))
	reqHit.Header.Set(managementTokenHeader, tok)
	recHit := httptest.NewRecorder()
	h.ServeHTTP(recHit, reqHit)
	if recHit.Code != http.StatusOK {
		t.Fatalf("expected 200 with token, got %d body=%s", recHit.Code, recHit.Body.String())
	}

	// 3. GET /api/launcher/usage returns recorded frecency & rejects plugin origins
	recUsage := httptest.NewRecorder()
	h.ServeHTTP(recUsage, httptest.NewRequest(http.MethodGet, "/api/launcher/usage", nil))
	if recUsage.Code != http.StatusOK {
		t.Fatalf("GET /api/launcher/usage status=%d", recUsage.Code)
	}
	if !strings.Contains(recUsage.Body.String(), `"tool:jsonbox"`) {
		t.Fatalf("expected recorded key in usage response: %s", recUsage.Body.String())
	}

	badOrigin := httptest.NewRequest(http.MethodGet, "/api/launcher/usage", nil)
	badOrigin.Header.Set("Origin", "http://jsonbox.ihub.localhost:8790")
	recBad := httptest.NewRecorder()
	h.ServeHTTP(recBad, badOrigin)
	if recBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for plugin origin, got %d", recBad.Code)
	}
}
