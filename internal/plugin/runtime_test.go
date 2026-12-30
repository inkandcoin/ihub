package plugin

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/cards"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
)

func TestDualModeBuiltinsDefaultRuntimeAndSwitch(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	linksYAML := "- 书签栏:\n    - GitHub:\n        - id: gh\n          href: https://github.com/\n"
	if err := os.WriteFile(filepath.Join(paths.Root, "links.yaml"), []byte(linksYAML), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(paths)
	defer mgr.Close()

	// Defaults: links/services in-process, httpjson/rss/vitals process.
	wantDefaults := map[string]string{
		"links": "inprocess", "services": "inprocess",
		"httpjson": "process", "rss": "process", "vitals": "process",
	}
	infos := map[string]Info{}
	for _, info := range mgr.List("zh-CN", "http://127.0.0.1:8790") {
		infos[info.ID] = info
	}
	for id, wantRT := range wantDefaults {
		info, ok := infos[id]
		if !ok {
			t.Fatalf("missing built-in plugin %s in List", id)
		}
		if info.Runtime != wantRT || !info.CanInProcess {
			t.Fatalf("plugin %s runtime=%q can_inprocess=%v, want %s/true", id, info.Runtime, info.CanInProcess, wantRT)
		}
	}

	// In-process tiles for links emit link.group.* without spawning a single process.
	tiles := mgr.GetAllTiles(context.Background(), "zh-CN", true)
	foundGroup := false
	for _, tl := range tiles {
		if strings.HasPrefix(tl.ID, "link.group.") {
			foundGroup = true
		}
	}
	if !foundGroup {
		t.Fatalf("expected link.group tile from in-process links plugin, got %+v", tiles)
	}
	if mgr.RunningCount() != 0 {
		t.Fatalf("in-process plugins must never spawn child processes, running=%d", mgr.RunningCount())
	}

	// /api/links via api_prefixes proxy works in-process.
	rec := httptest.NewRecorder()
	mgr.ProxyRequest(rec, httptest.NewRequest(http.MethodGet, "/api/links", nil), "links", "/api/links", "zh-CN")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"gh"`) {
		t.Fatalf("in-process /api/links proxy failed: %d %s", rec.Code, rec.Body.String())
	}

	// Non-Go plugins cannot be moved into process.
	if err := mgr.SetRuntimeMode("hello-missing", "inprocess"); err == nil {
		t.Fatal("expected error for unknown plugin")
	}

	// Switch links -> process in config (without spawning test binary in unit test, check persisted mode).
	if err := mgr.SetRuntimeMode("links", "process"); err != nil {
		t.Fatal(err)
	}
	mode, canLocal, ok := mgr.RuntimeInfo("links")
	if !ok || mode != "process" || !canLocal {
		t.Fatalf("RuntimeInfo after switch: %s %v %v", mode, canLocal, ok)
	}
	cfg, _, _ := config.LoadFrom(paths.ConfigFile)
	if cfg.Plugins.Runtime["links"] != "process" {
		t.Fatalf("ihub.yaml plugins.runtime not persisted: %+v", cfg.Plugins.Runtime)
	}

	// Switch back to in-process: back in memory, RunningCount remains 0.
	if err := mgr.SetRuntimeMode("links", "inprocess"); err != nil {
		t.Fatal(err)
	}
	if mode, _, _ := mgr.RuntimeInfo("links"); mode != "inprocess" {
		t.Fatalf("expected inprocess after switch back, got %s", mode)
	}
	_ = time.Now()
}

func BenchmarkDirectVsInProcessPluginTiles(b *testing.B) {
	t := &testing.T{}
	paths := config.ResolvePathsFrom(t.TempDir())
	_ = paths.EnsureLayout()
	linksYAML := "- 书签栏:\n"
	for i := 0; i < 10; i++ {
		linksYAML += "- Item:\n    - id: item\n      href: https://example.com/\n"
	}
	// Use realistic links config
	linksYAML = "- 书签栏:\n"
	for i := 0; i < 10; i++ {
		linksYAML += "    - 链接" + string(rune('A'+i)) + ":\n        - id: link" + string(rune('a'+i)) + "\n          href: https://example.com/\n"
	}
	_ = os.WriteFile(filepath.Join(paths.Root, "links.yaml"), []byte(linksYAML), 0o644)

	store := cards.NewStore(paths)
	mgr := NewManager(paths)
	defer mgr.Close()

	b.Run("direct_store", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			_ = store.LinkWallCells("zh-CN")
		}
	})
	b.Run("inprocess_http_handler", func(b *testing.B) {
		lb := newLocalBackend(mgr.builtins["links"].newHandler())
		for i := 0; i < b.N; i++ {
			req := httptest.NewRequest(http.MethodGet, "http://plugin.local/tile/cells", nil)
			req.Header.Set("X-IHub-Locale", "zh-CN")
			rec := httptest.NewRecorder()
			lb.proxy.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				b.Fatalf("status %d", rec.Code)
			}
		}
	})
}

func TestClipboardIsRegisteredInProcessOnly(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	store := clipboard.NewStore(paths)
	mgr := NewManager(paths)
	defer mgr.Close()
	mgr.SetClipboardStore(store)

	found := false
	for _, info := range mgr.List("zh-CN", "http://127.0.0.1:8790") {
		if info.ID == "clipboard" {
			found = true
			if !info.InProcessOnly || info.Runtime != "inprocess" || info.Name != "剪贴板" {
				t.Fatalf("unexpected clipboard Info: %+v", info)
			}
		}
	}
	if !found {
		t.Fatal("clipboard not listed in plugin manager List")
	}

	// Switching clipboard to process is rejected (even after yaml patch, effectiveRuntime stays inprocess).
	if err := mgr.SetRuntimeMode("clipboard", "process"); err == nil {
		t.Fatal("expected error switching clipboard to process")
	}
	if mode, _, _ := mgr.RuntimeInfo("clipboard"); mode != "inprocess" {
		t.Fatalf("clipboard runtime should remain inprocess, got %s", mode)
	}

	// Proxy requests share the host's store instance (no separate in-memory copy).
	rec := httptest.NewRecorder()
	mgr.ProxyRequest(rec, httptest.NewRequest(http.MethodPost, "/api/clipboard", strings.NewReader(`{"content":"shared-store-hello"}`)), "clipboard", "/api/clipboard", "zh-CN")
	if rec.Code != http.StatusOK {
		t.Fatalf("clipboard POST via proxy failed: %d %s", rec.Code, rec.Body.String())
	}
	items := store.List(clipboard.Query{Text: "shared-store-hello"})
	if len(items) != 1 {
		t.Fatalf("proxy write did not land in shared host store: %+v", items)
	}
	if mgr.RunningCount() != 0 {
		t.Fatalf("clipboard must never spawn a subprocess, got %d", mgr.RunningCount())
	}
}
