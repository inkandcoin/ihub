package plugin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestBuiltinViewsExposeHTMLPanels(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	// builtinSpecs materializes all 4 migrated panels into cache dirs with Panel="panel" and dir set.
	specs := builtinSpecs(paths, nil)
	for _, id := range []string{"links", "services", "rss", "vitals"} {
		spec, ok := specs[id]
		if !ok || spec.manifest.Panel != "panel" || spec.dir == "" {
			t.Fatalf("builtin %s missing embedded panel wiring: %+v", id, spec.manifest)
		}
	}

	mgr := NewManager(paths)
	defer mgr.Close()
	list := mgr.List("zh-CN", "http://127.0.0.1:8790")
	wantURLs := map[string]string{
		"links":    "http://links.ihub.localhost:8790/",
		"services": "http://services.ihub.localhost:8790/",
		"rss":      "http://rss.ihub.localhost:8790/",
		"vitals":   "http://vitals.ihub.localhost:8790/",
	}
	seen := map[string]bool{}
	for _, info := range list {
		want, ok := wantURLs[info.ID]
		if !ok {
			continue
		}
		seen[info.ID] = true
		if !info.HasPanel || info.PanelURL != want {
			t.Fatalf("%s panel metadata: hasPanel=%v panelURL=%q want %q", info.ID, info.HasPanel, info.PanelURL, want)
		}
		filePath, err := mgr.ResolvePanelFile(info.ID, "")
		if err != nil {
			t.Fatalf("ResolvePanelFile(%s): %v", info.ID, err)
		}
		raw, err := os.ReadFile(filePath)
		if err != nil || !strings.Contains(string(raw), "<script>") || !strings.Contains(string(raw), "ihub:theme") {
			t.Fatalf("%s panel HTML missing script/theme bridge (%d bytes, err=%v)", info.ID, len(raw), err)
		}
		iconPath, err := mgr.ResolvePanelFile(info.ID, "app-icon.svg")
		if err != nil {
			t.Fatalf("ResolvePanelFile(%s, app-icon.svg): %v", info.ID, err)
		}
		if iconRaw, err := os.ReadFile(iconPath); err != nil || len(iconRaw) == 0 {
			t.Fatalf("%s panel icon missing (%d bytes, err=%v)", info.ID, len(iconRaw), err)
		}
	}
	for id := range wantURLs {
		if !seen[id] {
			t.Fatalf("builtin %s missing from Manager.List", id)
		}
	}

	// Standalone manifests for rss/vitals also declare panel so external packaging ships panel/.
	for _, id := range []string{"rss", "vitals"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "plugins", id, "manifest.json"))
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil || m["panel"] != "panel" {
			t.Fatalf("plugins/%s/manifest.json must declare panel: %v %v", id, m["panel"], err)
		}
	}
}
