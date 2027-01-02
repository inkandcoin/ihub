package plugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func writeQuickPanelPlugin(t *testing.T, root, quickPanel string) string {
	t.Helper()
	dir := filepath.Join(root, "demoq")
	if err := os.MkdirAll(filepath.Join(dir, "panel", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{
		filepath.Join("panel", "index.html"),
		filepath.Join("panel", "quick.html"),
		filepath.Join("panel", "sub", "index.html"),
	} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("<!doctype html><title>q</title>"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mf := map[string]any{
		"id":      "demoq",
		"version": "0.1.0",
		"panel":   "panel",
	}
	if quickPanel != "" {
		mf["launcher"] = map[string]any{"quick_panel": quickPanel}
	}
	raw, _ := json.Marshal(mf)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestLauncherQuickPanelValidationAndURLs(t *testing.T) {
	// Accepted forms: plugin-root relative file, panel-relative file, "." root, directory.
	cases := map[string]string{
		"panel/quick.html": "http://demoq.ihub.localhost:8790/quick.html",
		"quick.html":       "http://demoq.ihub.localhost:8790/quick.html",
		".":                "http://demoq.ihub.localhost:8790/",
		"panel":            "http://demoq.ihub.localhost:8790/",
		"sub":              "http://demoq.ihub.localhost:8790/sub/",
	}
	for quick, wantURL := range cases {
		dir := writeQuickPanelPlugin(t, t.TempDir(), quick)
		mf, err := LoadManifest(dir)
		if err != nil {
			t.Fatalf("quick_panel %q should validate, got %v", quick, err)
		}
		if got := quickPanelURLFor(dir, mf.Panel, mf.Launcher.QuickPanel, "http://demoq.ihub.localhost:8790/"); got != wantURL {
			t.Fatalf("quick_panel %q: url = %q, want %q", quick, got, wantURL)
		}
	}

	for _, bad := range []string{"../escape.html", "panel/../index.html", "../manifest.json", ".hidden.html", "sub/../../index.html"} {
		dir := writeQuickPanelPlugin(t, t.TempDir(), bad)
		if _, err := LoadManifest(dir); err == nil {
			t.Fatalf("quick_panel %q must be rejected", bad)
		}
	}

	// Nonexistent quick_panel target is safely omitted from List() metadata (falls back to panel).
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	writeQuickPanelPlugin(t, paths.PluginsDir, "missing.html")
	mgr := NewManager(paths)
	defer mgr.Close()
	var found Info
	for _, info := range mgr.List("en", "http://127.0.0.1:8790") {
		if info.ID == "demoq" {
			found = info
			break
		}
	}
	if found.ID == "" || found.QuickPanelURL != "" || found.PanelURL != "http://demoq.ihub.localhost:8790/" {
		t.Fatalf("missing quick_panel should yield empty QuickPanelURL while keeping PanelURL: %+v", found)
	}
}

func TestLauncherAcceptsValidation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "ctxplug")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Normalizes case and deduplicates valid kinds.
	valid := `{"id":"ctxplug","version":"0.1.0","launcher":{"accepts":["JSON","url","json","Color"]}}`
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(valid), 0o644); err != nil {
		t.Fatal(err)
	}
	mf, err := LoadManifest(dir)
	if err != nil {
		t.Fatalf("valid accepts should load: %v", err)
	}
	want := []string{"json", "url", "color"}
	if len(mf.Launcher.Accepts) != len(want) {
		t.Fatalf("accepts = %v, want %v", mf.Launcher.Accepts, want)
	}
	for i := range want {
		if mf.Launcher.Accepts[i] != want[i] {
			t.Fatalf("accepts[%d] = %q, want %q", i, mf.Launcher.Accepts[i], want[i])
		}
	}

	// Rejects unknown kind.
	bad := `{"id":"ctxplug","version":"0.1.0","launcher":{"accepts":["json","binary_blob"]}}`
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(bad), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadManifest(dir); err == nil {
		t.Fatalf("expected invalid accepts kind to be rejected")
	}
}
