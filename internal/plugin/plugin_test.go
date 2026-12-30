package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestPluginUDSAndTCPOnDemandAndIdleReaper(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(paths)
	defer mgr.Close()

	exampleDir := buildGoHelloWorldExample(t)

	// 1. Link reference plugin (UDS on Unix)
	mf, _, err := mgr.Link(exampleDir, false)
	if err != nil {
		t.Fatalf("Link failed: %v", err)
	}
	if mf.ID != "hello-world" {
		t.Fatalf("unexpected id %q", mf.ID)
	}
	// Zero resident processes before first request!
	if got := mgr.RunningCount(); got != 0 {
		t.Fatalf("expected 0 running plugins before demand, got %d", got)
	}

	// 2. Bilingual list
	listZh := mgr.List("zh-CN", "http://127.0.0.1:8790")
	var foundHello *Info
	for i := range listZh {
		if listZh[i].ID == "hello-world" {
			foundHello = &listZh[i]
		}
	}
	if foundHello == nil || foundHello.Name != "你好世界" || !foundHello.HasPanel {
		t.Fatalf("unexpected zh list: %+v", listZh)
	}
	if foundHello.PanelURL != "http://hello-world.plugins.localhost:8790/" {
		t.Fatalf("unexpected isolated panel url: %q", listZh[0].PanelURL)
	}

	// 3. On-demand wake + proxy over UDS with X-IHub-Token
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/ping", nil)
	mgr.ProxyRequest(rec, req, "hello-world", "/api/ping", "zh-CN")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 from plugin proxy, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "来自独立插件进程的问候") {
		t.Fatalf("unexpected zh proxy body: %s", rec.Body.String())
	}
	if got := mgr.RunningCount(); got != 1 {
		t.Fatalf("expected 1 running plugin, got %d", got)
	}

	// 4. SWR tiles fetch & cache hit
	tiles := mgr.GetAllTiles(context.Background(), "en", false)
	var helloTiles []TileResult
	for _, tl := range tiles {
		if tl.PluginID == "hello-world" {
			helloTiles = append(helloTiles, tl)
		}
	}
	if len(helloTiles) != 1 || helloTiles[0].Status != "ok" || !strings.Contains(helloTiles[0].Summary, "On-demand active") {
		t.Fatalf("unexpected hello-world tiles: %+v", tiles)
	}

	// 5. Stop & verify TCP handshake transport too
	mgr.Stop("hello-world")
	if got := mgr.RunningCount(); got != 0 {
		t.Fatalf("expected 0 running after stop, got %d", got)
	}

	// Install a TCP-transport copy with 1s idle timeout to verify TCP handshake + idle reaper!
	tcpSrc := filepath.Join(t.TempDir(), "tcp-demo")
	if err := os.MkdirAll(tcpSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	buildGoBinary(t, filepath.Join(tcpSrc, "hello-world"))
	tcpManifest := map[string]any{
		"id":                   "tcp-demo",
		"version":              "0.1.0",
		"name":                 "TCP Demo",
		"command":              []string{"./hello-world"},
		"transport":            "tcp",
		"idle_timeout_seconds": 1,
	}
	mb, _ := json.Marshal(tcpManifest)
	if err := os.WriteFile(filepath.Join(tcpSrc, "manifest.json"), mb, 0o644); err != nil {
		t.Fatal(err)
	}

	if _, _, err := mgr.Install(tcpSrc, "", false); err != nil {
		t.Fatalf("Install tcp-demo failed: %v", err)
	}
	rec2 := httptest.NewRecorder()
	mgr.ProxyRequest(rec2, httptest.NewRequest(http.MethodGet, "/api/ping", nil), "tcp-demo", "/api/ping", "en")
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), "isolated plugin process") {
		t.Fatalf("tcp handshake proxy failed (%d): %s", rec2.Code, rec2.Body.String())
	}

	// Wait >1s and trigger idle reaper -> must reap to 0 running processes!
	time.Sleep(1150 * time.Millisecond)
	mgr.reapIdle()
	if got := mgr.RunningCount(); got != 0 {
		t.Fatalf("expected idle reaper to stop tcp-demo, got running=%d", got)
	}

	// 6. Disable & remove
	if err := mgr.SetEnabled("tcp-demo", false); err != nil {
		t.Fatal(err)
	}
	rec3 := httptest.NewRecorder()
	mgr.ProxyRequest(rec3, httptest.NewRequest(http.MethodGet, "/api/ping", nil), "tcp-demo", "/api/ping", "en")
	if rec3.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disabled plugin, got %d", rec3.Code)
	}
	if removed, err := mgr.Remove("tcp-demo"); err != nil || !removed {
		t.Fatalf("Remove failed: removed=%v err=%v", removed, err)
	}
}

func buildGoBinary(t *testing.T, outBin string) {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "build", "-o", outBin, "./examples/plugins/hello-world")
	cmd.Dir = repoRoot
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build Go reference plugin failed: %v\n%s", err, out)
	}
}

func buildGoHelloWorldExample(t *testing.T) string {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	srcDir := filepath.Join(repoRoot, "examples", "plugins", "hello-world")
	dstDir := filepath.Join(t.TempDir(), "hello-world")
	if err := os.MkdirAll(filepath.Join(dstDir, "panel"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"manifest.json", filepath.Join("panel", "index.html")} {
		data, err := os.ReadFile(filepath.Join(srcDir, rel))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dstDir, rel), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	buildGoBinary(t, filepath.Join(dstDir, "hello-world"))
	return dstDir
}
