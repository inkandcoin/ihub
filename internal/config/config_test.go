package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestPatchYAMLPreservesComments(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ihub.yaml")

	initial := `# Keep this top comment!
version: 1
locale: auto # keep inline comment
wall:
  skin: ihub # favorite skin
`
	if err := os.WriteFile(path, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	etag, err := PatchYAML(path, func(doc *yaml.Node) error {
		if err := SetYAMLPath(doc, []string{"locale"}, &yaml.Node{
			Kind: yaml.ScalarNode, Tag: "!!str", Value: "zh-CN",
		}); err != nil {
			return err
		}
		return SetYAMLPath(doc, []string{"wall", "skin"}, &yaml.Node{
			Kind: yaml.ScalarNode, Tag: "!!str", Value: "cyber",
		})
	})
	if err != nil {
		t.Fatalf("PatchYAML failed: %v", err)
	}
	if etag == "" {
		t.Fatal("expected non-empty etag")
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, "# Keep this top comment!") {
		t.Fatalf("top comment lost:\n%s", text)
	}
	if !strings.Contains(text, "# keep inline comment") {
		t.Fatalf("inline comment lost:\n%s", text)
	}
	if !strings.Contains(text, "# favorite skin") {
		t.Fatalf("nested comment lost:\n%s", text)
	}

	cfg, gotETag, err := LoadFrom(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Locale != "zh-CN" || cfg.Wall.Skin != "cyber" {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}
	if gotETag != etag {
		t.Fatalf("etag mismatch: got %s want %s", gotETag, etag)
	}
}

func TestLoadEnvAndEnsureLayout(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("IHUB_CONFIG_DIR", dir)

	paths := ResolvePaths()
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{paths.StateDir, paths.DataDir, paths.CacheDir, paths.PluginsDir, paths.CapsulesDir, paths.RunDir} {
		if st, err := os.Stat(d); err != nil || !st.IsDir() {
			t.Fatalf("expected dir %s to exist", d)
		}
	}

	envContent := "# secret file\nAPI_KEY=\"secret-123\"\nEMPTY=\nPLAIN=hello\n"
	if err := os.WriteFile(paths.EnvFile, []byte(envContent), 0o600); err != nil {
		t.Fatal(err)
	}
	env := LoadEnv(paths.EnvFile)
	if env["API_KEY"] != "secret-123" || env["PLAIN"] != "hello" {
		t.Fatalf("unexpected env map: %+v", env)
	}
}
