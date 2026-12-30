package wall

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestWallPresentationSplitAndConflictCheck(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.ConfigFile, config.DefaultYAMLText(), 0o644); err != nil {
		t.Fatal(err)
	}

	store := NewStore(paths)
	res, err := store.Read()
	if err != nil {
		t.Fatal(err)
	}
	if res.Config.Skin != "ihub" || res.Config.Theme != "dark" {
		t.Fatalf("unexpected defaults: %+v", res.Config)
	}

	// Stale base_version -> ErrConflict (412)
	next := res.Config
	next.Skin = "cyber"
	next.Regions = []Region{{ID: "grp-1", Name: "Tools", Page: 0, Span: 6, Collapsed: true}}
	next.Groups = map[string]string{"vitals.host": "grp-1"}
	next.Layout = map[string]LayoutEntry{"vitals.host": {Page: 0, X: 0, Y: 0, W: 6, H: 2}}
	next.Folders = []Folder{{ID: "f1", Name: "Apps", MemberIDs: []string{"app:Safari"}}}

	if _, err := store.Save(next, `"sha256-stale"`); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}

	// Matching version succeeds, splits human fields into ihub.yaml (preserving comments)
	// and drag state into state/layout.json.
	saved, err := store.Save(next, res.Version)
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if saved.Config.Skin != "cyber" || len(saved.Config.Regions) != 1 || saved.Config.Regions[0].Span != 6 || !saved.Config.Regions[0].Collapsed {
		t.Fatalf("unexpected saved wall: %+v", saved.Config)
	}
	if len(saved.Config.Folders) != 1 || saved.Config.Layout["vitals.host"].W != 6 {
		t.Fatalf("layout state did not round-trip: %+v", saved.Config)
	}

	yamlRaw, _ := os.ReadFile(paths.ConfigFile)
	if !strings.Contains(string(yamlRaw), "# ihub configuration") {
		t.Fatalf("expected top YAML comment preserved:\n%s", string(yamlRaw))
	}
}
