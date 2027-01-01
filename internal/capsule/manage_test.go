package capsule

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBackupRestoreAndRemove(t *testing.T) {
	root := t.TempDir()
	s := NewStore(root)

	if _, err := s.Save("demo.html", []byte("v1"), ""); err != nil {
		t.Fatal(err)
	}
	if has, _, _ := s.HasBackup("demo.html"); has {
		t.Fatal("no backup expected after first write")
	}
	if _, err := s.Save("demo.html", []byte("v2"), ""); err != nil {
		t.Fatal(err)
	}
	has, _, _ := s.HasBackup("demo.html")
	if !has {
		t.Fatal("backup expected after overwrite")
	}
	if _, err := s.RestoreBackup("demo.html"); err != nil {
		t.Fatal(err)
	}
	if b, _, _, _ := s.Read("demo.html"); string(b) != "v1" {
		t.Fatalf("restored content = %q, want v1", string(b))
	}
	// Restoring again undoes the restore (previous v2 became .bak).
	if _, err := s.RestoreBackup("demo.html"); err != nil {
		t.Fatal(err)
	}
	if b, _, _, _ := s.Read("demo.html"); string(b) != "v2" {
		t.Fatalf("undo restore content = %q, want v2", string(b))
	}

	// Loose top-level file: sibling root-level data/ must never be touched.
	if _, err := s.Save("data/shared.json", []byte("{}"), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Remove("demo.html", true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "data", "shared.json")); err != nil {
		t.Fatal("root data/ must not be removed when deleting a loose capsule")
	}

	// Directory capsule: keep data on remove_data=false, remove on remove_data=true.
	_, _ = s.Save("app/index.html", []byte("<html>app</html>"), "")
	_, _ = s.Save("app/data/state.json", []byte("{}"), "")
	kept, err := s.Remove("app/index.html", false)
	if err != nil || !kept {
		t.Fatalf("expected keptData=true, got %v err=%v", kept, err)
	}
	if _, err := os.Stat(filepath.Join(root, "app", "data", "state.json")); err != nil {
		t.Fatal("data/ should remain when remove_data=false")
	}

	_, _ = s.Save("app2/index.html", []byte("<html>app</html>"), "")
	_, _ = s.Save("app2/data/state.json", []byte("{}"), "")
	if _, err := s.Remove("app2/index.html", true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "app2")); !os.IsNotExist(err) {
		t.Fatal("app2 folder should be removed after removing entry and data")
	}
}

func TestMetaStoreAndValidation(t *testing.T) {
	s := NewMetaStore(filepath.Join(t.TempDir(), "state", "capsules.json"))
	iv := 5
	if err := s.Set("a.html", Meta{Title: "A", Icon: "📄", Order: &iv}); err != nil {
		t.Fatal(err)
	}
	if got := s.GetEntry("a.html"); got.Title != "A" || got.Order == nil || *got.Order != 5 {
		t.Fatalf("unexpected meta: %+v", got)
	}
	// Order with Disabled false and Order nil etc. — empty Meta deletes key
	if err := s.Set("a.html", Meta{}); err != nil {
		t.Fatal(err)
	}
	if got := s.GetEntry("a.html"); got != (Meta{}) {
		t.Fatalf("expected zero meta after delete, got %+v", got)
	}

	if err := ValidateIcon("javascript:alert(1)"); err == nil {
		t.Fatal("javascript: icon must be rejected")
	}
	if err := ValidateIcon("https://example.com/i.png"); err != nil {
		t.Fatal("https icon should be allowed")
	}
	if err := ValidateIcon("📚"); err != nil {
		t.Fatal("emoji icon should be allowed")
	}

	name, err := SanitizeImportName("../../evil/../笔记.html")
	if err != nil || name != "笔记.html" {
		t.Fatalf("sanitized name = %q err=%v", name, err)
	}
	name2, err := SanitizeImportName("page.txt")
	if err != nil || name2 != "page.html" {
		t.Fatalf("suffix normalized = %q err=%v", name2, err)
	}
}
