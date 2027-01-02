package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestServerSecurityIsolationAndCoreRoutes(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()

	exampleDir := buildServerHelloWorldExample(t)
	if _, _, err := plugMgr.Link(exampleDir, false); err != nil {
		t.Fatalf("link example plugin: %v", err)
	}

	clipStore := clipboard.NewStore(paths)
	h := NewHandler(Dependencies{
		Mode:      "test",
		Paths:     paths,
		Wall:      wall.NewStore(paths),
		Capsules:  capsule.NewStore(paths.CapsulesDir),
		Clipboard: clipStore,
		Plugins:   plugMgr,
	})

	// 1. Health OK
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/health?locale=zh-CN", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"locale":"zh-CN"`) {
		t.Fatalf("unexpected health: %d %s", rec.Code, rec.Body.String())
	}

	// 2. Capsule Referer -> /api/health MUST return 403
	reqRef := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	reqRef.Header.Set("Referer", "http://127.0.0.1:8790/capsules/demo.html")
	recRef := httptest.NewRecorder()
	h.ServeHTTP(recRef, reqRef)
	if recRef.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for capsule referer, got %d", recRef.Code)
	}

	// 3. Plugin subdomain Origin -> /api/health MUST return 403
	reqOrig := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	reqOrig.Header.Set("Origin", "http://hello-world.ihub.localhost:8790")
	recOrig := httptest.NewRecorder()
	h.ServeHTTP(recOrig, reqOrig)
	if recOrig.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for plugin origin, got %d", recOrig.Code)
	}

	// 4. Legacy path still 404; real install endpoint requires management auth (401) and blocks plugin origins (403).
	recInst := httptest.NewRecorder()
	h.ServeHTTP(recInst, httptest.NewRequest(http.MethodPost, "/api/plugin-install", strings.NewReader(`{"source":"evil"}`)))
	if recInst.Code != http.StatusNotFound && recInst.Code != http.StatusMethodNotAllowed {
		t.Fatalf("legacy plugin install endpoint must not exist, got %d", recInst.Code)
	}
	recNoAuth := httptest.NewRecorder()
	h.ServeHTTP(recNoAuth, httptest.NewRequest(http.MethodPost, "/api/plugins/install", strings.NewReader(`{"source":"evil","confirmed":true}`)))
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/plugins/install must return 401, got %d", recNoAuth.Code)
	}

	// 5. Plugin isolated subdomain serves panel HTML with CSP AND proxies /api/ping to plugin backend
	reqPanel := httptest.NewRequest(http.MethodGet, "http://hello-world.ihub.localhost:8790/", nil)
	recPanel := httptest.NewRecorder()
	h.ServeHTTP(recPanel, reqPanel)
	if recPanel.Code != http.StatusOK || !strings.Contains(recPanel.Header().Get("Content-Security-Policy"), "connect-src 'self'") {
		t.Fatalf("unexpected subdomain panel: %d csp=%q", recPanel.Code, recPanel.Header().Get("Content-Security-Policy"))
	}

	reqPing := httptest.NewRequest(http.MethodGet, "http://hello-world.ihub.localhost:8790/api/ping", nil)
	recPing := httptest.NewRecorder()
	h.ServeHTTP(recPing, reqPing)
	if recPing.Code != http.StatusOK || !strings.Contains(recPing.Body.String(), `"ok": true`) && !strings.Contains(recPing.Body.String(), `"ok":true`) {
		t.Fatalf("unexpected subdomain plugin proxy: %d %s", recPing.Code, recPing.Body.String())
	}

	// 6. Capsule PUT policy + If-Match ETag 412:
	//    - Standard HTML rejects client PUT self-rewrite (403)
	//    - ./data/* files & self-contained HTML (e.g. TiddlyWiki) accept PUT with If-Match ETag 412
	recPutBad := httptest.NewRecorder()
	h.ServeHTTP(recPutBad, httptest.NewRequest(http.MethodPut, "/capsules/note.html", bytes.NewBufferString("<h1>v1</h1>")))
	if recPutBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for standard HTML PUT, got %d", recPutBad.Code)
	}
	recPut1 := httptest.NewRecorder()
	h.ServeHTTP(recPut1, httptest.NewRequest(http.MethodPut, "/capsules/app/data/state.json", bytes.NewBufferString(`{"v":1}`)))
	if recPut1.Code != http.StatusOK {
		t.Fatalf("put data v1 failed: %d", recPut1.Code)
	}
	reqPutStale := httptest.NewRequest(http.MethodPut, "/capsules/app/data/state.json", bytes.NewBufferString(`{"v":2}`))
	reqPutStale.Header.Set("If-Match", `"sha256-stale"`)
	recPutStale := httptest.NewRecorder()
	h.ServeHTTP(recPutStale, reqPutStale)
	if recPutStale.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 for stale capsule If-Match, got %d", recPutStale.Code)
	}
	recPutSelf := httptest.NewRecorder()
	h.ServeHTTP(recPutSelf, httptest.NewRequest(http.MethodPut, "/capsules/wiki.html", bytes.NewBufferString(`<!doctype html><meta name="ihub-capsule-storage" content="self-contained"><h1>v1</h1>`)))
	if recPutSelf.Code != http.StatusOK {
		t.Fatalf("self-contained HTML PUT failed: %d %s", recPutSelf.Code, recPutSelf.Body.String())
	}

	// 7. 2D Wall API (/api/dashboard/wall, /api/dashboard/cells, /api/tools)
	recWall := httptest.NewRecorder()
	h.ServeHTTP(recWall, httptest.NewRequest(http.MethodGet, "/api/dashboard/wall", nil))
	if recWall.Code != http.StatusOK || !strings.Contains(recWall.Body.String(), `"skin":"ihub"`) {
		t.Fatalf("unexpected wall response: %d %s", recWall.Code, recWall.Body.String())
	}
	recWallConflict := httptest.NewRecorder()
	h.ServeHTTP(recWallConflict, httptest.NewRequest(http.MethodPost, "/api/dashboard/wall", strings.NewReader(`{"base_version":"\"sha256-stale\"","config":{"theme":"light","skin":"cyber"}}`)))
	if recWallConflict.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 for stale wall base_version, got %d", recWallConflict.Code)
	}

	recCells := httptest.NewRecorder()
	h.ServeHTTP(recCells, httptest.NewRequest(http.MethodGet, "/api/dashboard/cells?locale=zh-CN", nil))
	if recCells.Code != http.StatusOK || !strings.Contains(recCells.Body.String(), `"vitals.host"`) || !strings.Contains(recCells.Body.String(), `"plugin.hello-world.greeting"`) {
		t.Fatalf("unexpected cells response: %d %s", recCells.Code, recCells.Body.String())
	}

	recTools := httptest.NewRecorder()
	h.ServeHTTP(recTools, httptest.NewRequest(http.MethodGet, "/api/tools?locale=zh-CN", nil))
	if recTools.Code != http.StatusOK || !strings.Contains(recTools.Body.String(), `"dashboard"`) || !strings.Contains(recTools.Body.String(), `"clipboard"`) || !strings.Contains(recTools.Body.String(), `"hello-world"`) {
		t.Fatalf("unexpected tools response: %d %s", recTools.Code, recTools.Body.String())
	}

	// 8. Built-in Clipboard HTTP API CRUD, pin, clear, media, wall cell, and Referer guard
	recClipAdd := httptest.NewRecorder()
	h.ServeHTTP(recClipAdd, httptest.NewRequest(http.MethodPost, "/api/clipboard", strings.NewReader(`{"content":"https://wails.io","source_app":"Safari"}`)))
	if recClipAdd.Code != http.StatusOK || !strings.Contains(recClipAdd.Body.String(), `"kind":"url"`) {
		t.Fatalf("unexpected clipboard add: %d %s", recClipAdd.Code, recClipAdd.Body.String())
	}
	recClipPin := httptest.NewRecorder()
	h.ServeHTTP(recClipPin, httptest.NewRequest(http.MethodPost, "/api/clipboard/1/pin", nil))
	if recClipPin.Code != http.StatusOK || !strings.Contains(recClipPin.Body.String(), `"pinned":true`) {
		t.Fatalf("unexpected clipboard pin: %d %s", recClipPin.Code, recClipPin.Body.String())
	}
	recClipList := httptest.NewRecorder()
	h.ServeHTTP(recClipList, httptest.NewRequest(http.MethodGet, "/api/clipboard?q=wails&pinned=true", nil))
	if recClipList.Code != http.StatusOK || !strings.Contains(recClipList.Body.String(), `"https://wails.io"`) {
		t.Fatalf("unexpected clipboard list: %d %s", recClipList.Code, recClipList.Body.String())
	}
	recClipGuard := httptest.NewRecorder()
	reqClipGuard := httptest.NewRequest(http.MethodGet, "/api/clipboard", nil)
	reqClipGuard.Header.Set("Referer", "http://127.0.0.1:8790/capsules/evil.html")
	h.ServeHTTP(recClipGuard, reqClipGuard)
	if recClipGuard.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for capsule referer on /api/clipboard, got %d", recClipGuard.Code)
	}
	recClipCells := httptest.NewRecorder()
	h.ServeHTTP(recClipCells, httptest.NewRequest(http.MethodGet, "/api/dashboard/cells?locale=zh-CN", nil))
	if recClipCells.Code != http.StatusOK || !strings.Contains(recClipCells.Body.String(), `"clipboard.history"`) {
		t.Fatalf("expected clipboard.history wall cell: %d %s", recClipCells.Code, recClipCells.Body.String())
	}
}

func TestResolveOpenTargetValidation(t *testing.T) {
	if got, err := resolveOpenTarget("http://127.0.0.1:8790", "links", "", ""); err != nil || got != "http://127.0.0.1:8790/?tool=links" {
		t.Fatalf("unexpected tool target: %q %v", got, err)
	}
	if got, _ := resolveOpenTarget("http://evil.example.com:8790", "dashboard", "", ""); got != "http://127.0.0.1:8790/" {
		t.Fatalf("host header injection not pinned to loopback: %s", got)
	}
	if got, _ := resolveOpenTarget("http://127.0.0.1:8790", "settings", "", ""); got != "http://127.0.0.1:8790/?view=settings" {
		t.Fatalf("unexpected settings target: %s", got)
	}
	if got, err := resolveOpenTarget("", "", "/capsules/note.html", ""); err != nil || got != "http://127.0.0.1:8790/capsules/note.html" {
		t.Fatalf("unexpected capsule target: %s %v", got, err)
	}
	if _, err := resolveOpenTarget("", "", "/etc/passwd", ""); err == nil {
		t.Fatal("expected rejection for non-capsules relative path")
	}
	if _, err := resolveOpenTarget("", "", "", "file:///Users/yifeitao/.ssh"); err == nil {
		t.Fatal("expected rejection for file:// URL")
	}
	if _, err := resolveOpenTarget("", "", "", "javascript:alert(1)"); err == nil {
		t.Fatal("expected rejection for javascript: URL")
	}
	if got, err := resolveOpenTarget("", "", "", "https://example.com/page"); err != nil || got != "https://example.com/page" {
		t.Fatalf("https URL should be allowed: %s %v", got, err)
	}
}

func buildServerHelloWorldExample(t *testing.T) string {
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
	cmd := exec.Command("go", "build", "-o", filepath.Join(dstDir, "hello-world"), "./examples/plugins/hello-world")
	cmd.Dir = repoRoot
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build Go reference plugin failed: %v\n%s", err, out)
	}
	return dstDir
}
