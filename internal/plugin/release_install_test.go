package plugin

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

type fakeReleaseServer struct {
	srv       *httptest.Server
	archives  map[string][]byte
	checksums map[string]string
}

func buildTarGz(t *testing.T, files map[string]string, wrapDir string, mode int64) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		hdrName := name
		if wrapDir != "" {
			hdrName = wrapDir + "/" + name
		}
		hdr := &tar.Header{Name: hdrName, Mode: mode, Size: int64(len(content)), Typeflag: tar.TypeReg}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(tw, content); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func newFakeReleaseServer(t *testing.T) *fakeReleaseServer {
	t.Helper()
	f := &fakeReleaseServer{
		archives:  map[string][]byte{},
		checksums: map[string]string{},
	}
	files := map[string]string{
		"manifest.json":    `{"id":"rel-widget","version":"1.2.3","name":"Rel Widget","command":["./rel-widget"],"api_prefixes":["/api/rel-widget"]}`,
		"rel-widget":       "#!/bin/sh\necho ok\n",
		"panel/index.html": "<html><body>panel</body></html>",
	}
	assetName := "rel-widget-" + runtime.GOOS + "-" + runtime.GOARCH + ".tar.gz"
	tarData := buildTarGz(t, files, "", 0o644) // deliberately non-exec header to test chmod fix
	f.archives[assetName] = tarData
	sum := sha256.Sum256(tarData)
	f.checksums[assetName] = hex.EncodeToString(sum[:])

	// Wrapped single-folder zip asset for direct URL tests
	fsrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/repos/"):
			if strings.HasSuffix(r.URL.Path, "/releases/tags/v1.2.3") || strings.HasSuffix(r.URL.Path, "/releases/latest") {
				assets := []map[string]any{}
				for name := range f.archives {
					assets = append(assets, map[string]any{
						"name":                 name,
						"browser_download_url": f.srv.URL + "/assets/" + name,
					})
				}
				assets = append(assets, map[string]any{
					"name":                 "checksums.txt",
					"browser_download_url": f.srv.URL + "/assets/checksums.txt",
				})
				_ = json.NewEncoder(w).Encode(map[string]any{"tag_name": "v1.2.3", "assets": assets})
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"Not Found"}`))
		case strings.HasPrefix(r.URL.Path, "/assets/checksums.txt"):
			for name, ck := range f.checksums {
				fmt.Fprintf(w, "%s  %s\n", ck, name)
			}
		case strings.HasPrefix(r.URL.Path, "/assets/"):
			name := strings.TrimPrefix(r.URL.Path, "/assets/")
			data, ok := f.archives[name]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(data)
		case r.URL.Path == "/registry.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"plugins": []map[string]any{
					{"id": "reg-widget", "name": "Reg Widget", "repo": "acme/widget", "ref": "v1.2.3", "version": "1.2.3"},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(fsrv.Close)
	f.srv = fsrv
	return f
}

func newReleaseMgr(t *testing.T) (*Manager, config.Paths) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("IHUB_CONFIG_DIR", dir)
	paths := config.ResolvePathsFrom(dir)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	m := NewManager(paths)
	t.Cleanup(m.Close)
	return m, paths
}

func TestInstallFromGitHubReleaseBundle(t *testing.T) {
	f := newFakeReleaseServer(t)
	m, paths := newReleaseMgr(t)
	t.Setenv("IHUB_GITHUB_API_URL", f.srv.URL)

	mf, rep, err := m.InstallWithOptions(InstallOptions{
		Source: "acme/widget@v1.2.3",
		Mode:   "release",
	})
	if err != nil {
		t.Fatalf("release install failed: %v", err)
	}
	if mf.ID != "rel-widget" || rep.Method != "release" || !rep.ChecksumVerified || rep.Ref != "v1.2.3" {
		t.Fatalf("unexpected report: mf=%+v rep=%+v", mf, rep)
	}
	bin := filepath.Join(paths.PluginsDir, "rel-widget", "rel-widget")
	fi, err := os.Stat(bin)
	if err != nil || fi.Mode()&0o111 == 0 {
		t.Fatalf("binary missing exec permission after install: %v", err)
	}
	if _, err := os.Stat(filepath.Join(paths.PluginsDir, "rel-widget", "panel", "index.html")); err != nil {
		t.Fatalf("panel file not installed: %v", err)
	}

	// Reinstall with force over a dirtied destination (atomic replace removes stale file)
	stale := filepath.Join(paths.PluginsDir, "rel-widget", "stale-file.txt")
	_ = os.WriteFile(stale, []byte("old"), 0o644)
	if _, _, err := m.InstallWithOptions(InstallOptions{Source: "acme/widget", Ref: "v1.2.3", Force: true, Mode: "release"}); err != nil {
		t.Fatalf("force update failed: %v", err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatal("stale file survived atomic replace")
	}
	// Ensure no hidden staging leftovers remain visible
	entries, _ := os.ReadDir(paths.PluginsDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".install-") {
			t.Fatalf("leftover staging directory: %s", e.Name())
		}
	}
}

func TestChecksumMismatchNeverFallsBackOrInstalls(t *testing.T) {
	f := newFakeReleaseServer(t)
	m, paths := newReleaseMgr(t)
	t.Setenv("IHUB_GITHUB_API_URL", f.srv.URL)

	assetName := "rel-widget-" + runtime.GOOS + "-" + runtime.GOARCH + ".tar.gz"
	f.checksums[assetName] = strings.Repeat("0", 64)

	_, _, err := m.InstallWithOptions(InstallOptions{Source: "acme/widget@v1.2.3", Mode: "auto"})
	if err == nil || !strings.Contains(err.Error(), "SHA256 mismatch") {
		t.Fatalf("expected SHA256 mismatch hard error, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(paths.PluginsDir, "rel-widget")); !os.IsNotExist(statErr) {
		t.Fatal("mismatched bundle must not be installed")
	}
}

func TestBareRegistryIDAndDirectArchiveAndZipSlip(t *testing.T) {
	f := newFakeReleaseServer(t)
	m, paths := newReleaseMgr(t)
	t.Setenv("IHUB_GITHUB_API_URL", f.srv.URL)
	t.Setenv("IHUB_REGISTRY_URL", f.srv.URL+"/registry.json")

	// Bare ID resolved via registry.json
	mf, rep, err := m.InstallWithOptions(InstallOptions{Source: "reg-widget", Mode: "release"})
	if err != nil || mf.ID != "rel-widget" || rep.Method != "release" {
		t.Fatalf("registry bare id install failed: mf=%v rep=%+v err=%v", mf.ID, rep, err)
	}

	// Unknown bare ID returns clear error without hitting git
	_, _, err = m.InstallWithOptions(InstallOptions{Source: "does-not-exist-xyz"})
	if err == nil || !strings.Contains(err.Error(), "not found in registry") {
		t.Fatalf("expected registry not found error, got %v", err)
	}

	// Build a zip archive wrapped in a single top-level directory and install by direct URL
	zipData := func() []byte {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for name, content := range map[string]string{
			"manifest.json": `{"id":"zip-widget","version":"0.9.0","command":["./zw"]}`,
			"zw":            "#!/bin/sh\nexit 0\n",
		} {
			w, err := zw.Create("bundle-root/" + name)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, content)
		}
		_ = zw.Close()
		return buf.Bytes()
	}()
	f.archives["zip-pkg.zip"] = zipData
	// Also build clean tgz with wrapper folder for direct tar.gz URL
	f.archives["direct.tar.gz"] = buildTarGz(t, map[string]string{
		"manifest.json": `{"id":"direct-widget","version":"0.5.0","command":["./dw"]}`,
		"dw":            "#!/bin/sh\nexit 0\n",
	}, "direct-widget-1.0.0", 0o755)

	_, repZip, err := m.InstallWithOptions(InstallOptions{Source: f.srv.URL + "/assets/zip-pkg.zip"})
	if err != nil || repZip.Method != "release" {
		t.Fatalf("direct zip install failed: %v", err)
	}
	fi, err := os.Stat(filepath.Join(paths.PluginsDir, "zip-widget", "zw"))
	if err != nil || fi.Mode()&0o111 == 0 {
		t.Fatalf("zip binary not executable: %v", err)
	}

	_, _, err = m.InstallWithOptions(InstallOptions{Source: f.srv.URL + "/assets/direct.tar.gz"})
	if err != nil {
		t.Fatalf("wrapped tar.gz install failed: %v", err)
	}

	// Zip-slip archive must be rejected and never write outside extraction dir
	escapeDst := filepath.Join(paths.PluginsDir, "escaped-pwn.txt")
	var slipBuf bytes.Buffer
	zw := zip.NewWriter(&slipBuf)
	w1, _ := zw.Create("../escaped-pwn.txt")
	_, _ = w1.Write([]byte("pwn"))
	w2, _ := zw.Create("manifest.json")
	_, _ = w2.Write([]byte(`{"id":"evil","command":["./evil"]}`))
	_ = zw.Close()
	f.archives["slip.zip"] = slipBuf.Bytes()
	_, _, err = m.InstallWithOptions(InstallOptions{Source: f.srv.URL + "/assets/slip.zip"})
	if err == nil {
		t.Fatal("zip-slip archive should be rejected")
	}
	if _, err := os.Stat(escapeDst); !os.IsNotExist(err) {
		t.Fatal("zip-slip wrote file outside target")
	}

	// Source-only archive without built binary must fail cleanly
	f.archives["unbuilt.tar.gz"] = buildTarGz(t, map[string]string{
		"manifest.json": `{"id":"unbuilt-widget","command":["./unbuilt-widget"]}`,
		"main.go":       "package main\n",
	}, "", 0o644)
	_, _, err = m.InstallWithOptions(InstallOptions{Source: f.srv.URL + "/assets/unbuilt.tar.gz"})
	if err == nil || !strings.Contains(err.Error(), "missing executable") {
		t.Fatalf("expected missing executable error for source-only bundle, got %v", err)
	}
}

func TestGitCloneModeWithLocalRepoAndReleaseMode404(t *testing.T) {
	m, paths := newReleaseMgr(t)

	// Local git repo with tagged branch for offline clone test
	repoDir := t.TempDir()
	gitRun := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", repoDir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %s", args, string(out))
		}
	}
	_ = os.WriteFile(filepath.Join(repoDir, "manifest.json"), []byte(`{"id":"git-cloned-w","version":"0.1.0","command":["python3","app.py"]}`), 0o644)
	_ = os.WriteFile(filepath.Join(repoDir, "app.py"), []byte("print('hi')\n"), 0o755)
	gitRun("init", "-b", "main")
	gitRun("add", ".")
	gitRun("commit", "-m", "init")
	gitRun("tag", "v9.9.9")

	mf, rep, err := m.InstallWithOptions(InstallOptions{
		Source: "file://" + repoDir,
		Ref:    "v9.9.9",
		Mode:   "git",
	})
	if err != nil || mf.ID != "git-cloned-w" || rep.Method != "git-clone" {
		t.Fatalf("local git clone with tag failed: mf=%+v rep=%+v err=%v", mf, rep, err)
	}
	if _, err := os.Stat(filepath.Join(paths.PluginsDir, "git-cloned-w", "app.py")); err != nil {
		t.Fatal("cloned file missing")
	}

	// Mode=release on repo with 404 release must fail without attempting git clone
	f := newFakeReleaseServer(t)
	t.Setenv("IHUB_GITHUB_API_URL", f.srv.URL)
	_, _, err = m.InstallWithOptions(InstallOptions{Source: "acme/no-such-release@v0.0.0", Mode: "release"})
	if err == nil || !strings.Contains(err.Error(), "prebuilt release bundle unavailable") {
		t.Fatalf("expected release unavailable error, got %v", err)
	}
}
