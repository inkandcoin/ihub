package capsule

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCapsuleAtomicWriteETagAndBackup(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)

	// Path traversal & hidden segments rejected
	if _, err := store.ResolveSafe("../escape.html"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal, got %v", err)
	}
	if _, err := store.ResolveSafe(".bak/secret.html"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for hidden dir, got %v", err)
	}

	// Initial write
	etag1, err := store.Save("wiki/index.html", []byte("<h1>v1</h1>"), "")
	if err != nil {
		t.Fatalf("initial save failed: %v", err)
	}
	if _, err := store.Save("wiki/data/notes.json", []byte(`{"count":1}`), ""); err != nil {
		t.Fatalf("save capsule data failed: %v", err)
	}

	// List discovers wiki/index.html, ignores wiki/data/ and .bak/
	list := store.List()
	if len(list) != 1 || list[0].Name != "wiki" || !list[0].HasData {
		t.Fatalf("unexpected capsule list: %+v", list)
	}

	// Stale If-Match -> 412 conflict
	if _, err := store.Save("wiki/index.html", []byte("<h1>v2</h1>"), `"sha256-wrong"`); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}

	// Matching If-Match -> succeeds and saves 1 recovery backup under .bak/
	etag2, err := store.Save("wiki/index.html", []byte("<h1>v2</h1>"), etag1)
	if err != nil {
		t.Fatalf("matching save failed: %v", err)
	}
	if etag2 == etag1 {
		t.Fatal("expected new ETag")
	}

	bakBytes, err := os.ReadFile(filepath.Join(root, ".bak", "wiki__index.html.bak"))
	if err != nil {
		t.Fatalf("expected single .bak recovery copy: %v", err)
	}
	if string(bakBytes) != "<h1>v1</h1>" {
		t.Fatalf("unexpected backup content: %q", string(bakBytes))
	}
}

func TestScrapeLocalizedCapsuleTitle(t *testing.T) {
	root := t.TempDir()
	store := NewStore(root)
	html := `<!doctype html><html lang="zh-CN"><head>
<title>默认名称</title>
<meta name="ihub-capsule-title" lang="en" content="English Name">
<meta name="ihub-capsule-title" lang="zh-CN" content="中文名称">
<meta name="ihub-capsule-description" lang="en" content="English description">
<meta name="ihub-capsule-description" lang="zh-CN" content="中文描述">
</head><body></body></html>`
	if err := os.WriteFile(filepath.Join(root, "demo.html"), []byte(html), 0o644); err != nil {
		t.Fatal(err)
	}
	ms := NewMetaStore(filepath.Join(t.TempDir(), "capsules.json"))
	if title, _, desc := ms.Scrape(store, "demo.html", "en"); title != "English Name" || desc != "English description" {
		t.Fatalf("en scrape = %q / %q", title, desc)
	}
	if title, _, desc := ms.Scrape(store, "demo.html", "zh-CN"); title != "中文名称" || desc != "中文描述" {
		t.Fatalf("zh scrape = %q / %q", title, desc)
	}
	if title, _, _ := ms.Scrape(store, "demo.html", "fr-FR"); title != "English Name" {
		t.Fatalf("fallback title = %q", title)
	}
	if title, _, _ := ms.Scrape(store, "demo.html"); title != "默认名称" {
		t.Fatalf("default title = %q", title)
	}
}
