package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
)

func TestScaffoldPluginInitCapsuleNewAndCommandsSchema(t *testing.T) {
	root := t.TempDir()
	t.Setenv("IHUB_CONFIG_DIR", root)
	paths := config.ResolvePathsFrom(root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	// 1. ihub capsule new creates an HTML capsule wired to /__ihub/capsule-kit.js
	if code := run([]string{"capsule", "new", "--title", "Quick Pad", "quick-pad"}); code != 0 {
		t.Fatalf("capsule new exited %d", code)
	}
	capHTML, err := os.ReadFile(filepath.Join(paths.CapsulesDir, "quick-pad", "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	if len(capHTML) == 0 || !filepath.IsAbs(paths.CapsulesDir) {
		t.Fatalf("unexpected capsule output")
	}

	// 2. ihub plugin init generates a valid manifest with list-detail + quick_panel + accepts
	plugDir := filepath.Join(t.TempDir(), "mytool")
	if code := run([]string{"plugin", "init", "--dir", plugDir, "--lang", "py", "mytool"}); code != 0 {
		t.Fatalf("plugin init exited %d", code)
	}
	mf, err := plugin.LoadManifest(plugDir)
	if err != nil {
		t.Fatalf("generated manifest must validate cleanly: %v", err)
	}
	if mf.ID != "mytool" || mf.CLI == nil || mf.CLI.Render != "list-detail" {
		t.Fatalf("unexpected generated manifest: %+v", mf)
	}
	if mf.Launcher == nil || len(mf.Launcher.Accepts) == 0 || mf.Launcher.QuickPanel == "" {
		t.Fatalf("expected launcher quick_panel & accepts in scaffold: %+v", mf.Launcher)
	}

	// 3. Link generated plugin and verify ihub commands --schema & auth pair succeed
	if code := run([]string{"plugin", "link", plugDir}); code != 0 {
		t.Fatalf("plugin link exited %d", code)
	}
	if code := run([]string{"commands", "--schema"}); code != 0 {
		t.Fatalf("commands --schema exited %d", code)
	}
	if code := run([]string{"auth", "pair", "--json"}); code != 0 {
		t.Fatalf("auth pair --json exited %d", code)
	}
}
