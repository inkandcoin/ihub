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

func TestP2CapsuleKitAndCommandsSchema(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	// Plugin with render: "list-detail" and "grid" subcommands
	pdir := filepath.Join(paths.PluginsDir, "cataloger")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	mf := `{
	  "id": "cataloger",
	  "version": "0.1.0",
	  "name": {"en": "Cataloger", "zh-CN": "目录器"},
	  "command": ["./cataloger"],
	  "cli": {
	    "command": "catx",
	    "help": "Catalog queries",
	    "subcommands": [
	      {
	        "name": "search",
	        "method": "GET",
	        "path": "/api/search",
	        "render": "list-detail",
	        "params": [{"name": "q", "positional": true, "help": "Search term"}]
	      },
	      {
	        "name": "colors",
	        "method": "GET",
	        "path": "/api/colors",
	        "render": "grid"
	      }
	    ]
	  }
	}`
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

	// 1. /__ihub/capsule-kit.js is served with JS content-type and nosniff
	recKit := httptest.NewRecorder()
	h.ServeHTTP(recKit, httptest.NewRequest(http.MethodGet, "/__ihub/capsule-kit.js", nil))
	if recKit.Code != http.StatusOK {
		t.Fatalf("expected 200 for capsule-kit.js, got %d", recKit.Code)
	}
	if !strings.Contains(recKit.Header().Get("Content-Type"), "javascript") || recKit.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected headers for capsule-kit.js: %v", recKit.Header())
	}
	if !strings.Contains(recKit.Body.String(), "window.ihubCapsule") {
		t.Fatalf("capsule-kit.js missing window.ihubCapsule")
	}

	// 2. GET /api/commands?schema=1 returns JSON Schema entries for list-detail & grid subcommands
	recSchema := httptest.NewRecorder()
	h.ServeHTTP(recSchema, httptest.NewRequest(http.MethodGet, "/api/commands?schema=1", nil))
	if recSchema.Code != http.StatusOK {
		t.Fatalf("GET /api/commands?schema=1 status=%d body=%s", recSchema.Code, recSchema.Body.String())
	}
	var payload struct {
		OK    bool             `json:"ok"`
		Tools []map[string]any `json:"tools"`
	}
	if err := json.Unmarshal(recSchema.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	foundSearch := false
	foundColors := false
	for _, tool := range payload.Tools {
		if tool["name"] == "catx.search" && tool["render"] == "list-detail" {
			foundSearch = true
		}
		if tool["name"] == "catx.colors" && tool["render"] == "grid" {
			foundColors = true
		}
	}
	if !foundSearch || !foundColors {
		t.Fatalf("expected list-detail & grid schema tools, got: %s", recSchema.Body.String())
	}
}
