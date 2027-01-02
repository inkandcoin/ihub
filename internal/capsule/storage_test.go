package capsule

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestStorageModeDetectionAndUpgradeSafety(t *testing.T) {
	dir := t.TempDir()
	st := NewStore(dir)

	// 1. Standard capsule in a directory with sibling data/state.json
	if err := os.MkdirAll(filepath.Join(dir, "pad", "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Save("pad/index.html", []byte(`<!doctype html><meta name="ihub-capsule-storage" content="data"><title>Pad v1</title>`), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveClientPUT("pad/data/state.json", []byte(`{"note":"keep me"}`), ""); err != nil {
		t.Fatalf("PUT to ./data/ must succeed: %v", err)
	}

	// Standard HTML rejects client PUT self-rewrite
	if _, err := st.SaveClientPUT("pad/index.html", []byte(`<h1>hijack</h1>`), ""); !errors.Is(err, ErrHTMLPutForbidden) {
		t.Fatalf("expected ErrHTMLPutForbidden for standard HTML PUT, got %v", err)
	}

	// Standard capsule upgrades cleanly, preserves data/, and creates .bak
	if _, err := st.Upgrade("pad/index.html", []byte(`<!doctype html><title>Pad v2</title>`)); err != nil {
		t.Fatalf("Upgrade standard capsule failed: %v", err)
	}
	gotHTML, _, _, _ := st.Read("pad/index.html")
	if string(gotHTML) != `<!doctype html><title>Pad v2</title>` {
		t.Fatalf("unexpected upgraded HTML: %q", string(gotHTML))
	}
	gotData, _, _, err := st.Read("pad/data/state.json")
	if err != nil || string(gotData) != `{"note":"keep me"}` {
		t.Fatalf("data/state.json must be untouched after upgrade: err=%v data=%q", err, string(gotData))
	}
	if hasBak, _, _ := st.HasBackup("pad/index.html"); !hasBak {
		t.Fatal("expected .bak after upgrade")
	}

	// 2. Self-contained capsule (TiddlyWiki signature & explicit meta)
	twHTML := []byte(`<!doctype html><head><meta name="application-name" content="TiddlyWiki"></head><body>v1</body>`)
	if _, err := st.SaveClientPUT("wiki.html", twHTML, ""); err != nil {
		t.Fatalf("PUT for self-contained TiddlyWiki should succeed: %v", err)
	}
	if mode := st.StorageModeOf("wiki.html"); mode != StorageSelfContained {
		t.Fatalf("expected self-contained mode, got %q", mode)
	}
	// Self-contained capsule MUST refuse Upgrade
	if _, err := st.Upgrade("wiki.html", []byte(`<!doctype html><title>Empty TW</title>`)); !errors.Is(err, ErrSelfContainedLocked) {
		t.Fatalf("expected ErrSelfContainedLocked for TiddlyWiki upgrade, got %v", err)
	}
	// Verify List reports accurate StorageMode
	entries := st.List()
	modes := map[string]StorageMode{}
	for _, e := range entries {
		modes[e.Path] = e.Storage
	}
	if modes["pad/index.html"] != StorageData || modes["wiki.html"] != StorageSelfContained {
		t.Fatalf("unexpected listed storage modes: %+v", modes)
	}
}
