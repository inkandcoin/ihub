package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestCommandsCatalogAndRunEndpoints(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()

	exampleDir := buildServerHelloWorldExample(t)
	if _, _, err := plugMgr.Link(exampleDir, false); err != nil {
		t.Fatalf("link example plugin: %v", err)
	}

	h := NewHandler(Dependencies{
		Mode:      "test",
		Paths:     paths,
		Wall:      wall.NewStore(paths),
		Capsules:  capsule.NewStore(paths.CapsulesDir),
		Clipboard: clipboard.NewStore(paths),
		Plugins:   plugMgr,
	})

	// 1. GET /api/commands returns real catalog with localized fields and frontend keys.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/commands?locale=zh-CN", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/commands status = %d", rec.Code)
	}
	var cat struct {
		OK       bool `json:"ok"`
		Commands []struct {
			Command     string `json:"command"`
			Tool        string `json:"tool"`
			Help        string `json:"help"`
			Name        string `json:"name"`
			Subcommands []any  `json:"subcommands"`
			Params      []struct {
				Name     string `json:"name"`
				Required bool   `json:"required"`
			} `json:"params"`
		} `json:"commands"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &cat); err != nil || !cat.OK {
		t.Fatalf("bad catalog JSON: %v %s", err, rec.Body.String())
	}
	var foundHello bool
	foundNames := map[string]bool{}
	for _, c := range cat.Commands {
		foundNames[c.Command] = true
		if c.Command == "hello" {
			foundHello = true
			if c.Tool != "hello-world" || c.Name != "你好世界" || len(c.Subcommands) != 0 || c.Subcommands == nil || len(c.Params) != 1 {
				t.Fatalf("unexpected hello catalog entry: %+v", c)
			}
		}
	}
	if !foundHello {
		t.Fatalf("hello command missing from catalog (got %v)", foundNames)
	}
	// Built-in plugins also expose their declared commands.
	if !foundNames["links"] || !foundNames["rss"] {
		t.Fatalf("expected builtin links/rss commands in catalog, got %v", foundNames)
	}

	// 2. POST /api/commands/run without management token -> 401.
	post := func(payload string, token string, extraHeader map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/commands/run", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("X-IHub-Management-Token", token)
		}
		for k, v := range extraHeader {
			req.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	recNoAuth := post(`{"command":"hello","argv":["Bob"]}`, "", nil)
	if recNoAuth.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d: %s", recNoAuth.Code, recNoAuth.Body.String())
	}

	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatalf("EnsureManagementToken: %v", err)
	}

	// Cross-origin / plugin subdomain Origin with valid token is still rejected (403).
	recBadOrigin := post(`{"command":"hello","argv":["Bob"]}`, tok, map[string]string{"Origin": "http://hello-world.plugins.localhost"})
	if recBadOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for plugin subdomain Origin, got %d", recBadOrigin.Code)
	}
	recBadFetch := post(`{"command":"hello","argv":["Bob"]}`, tok, map[string]string{"Sec-Fetch-Site": "cross-site"})
	if recBadFetch.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for Sec-Fetch-Site cross-site, got %d", recBadFetch.Code)
	}

	// 3. Successful run returns {ok:true, result:{...}}.
	recOK := post(`{"command":"hello","argv":["Bob"],"locale":"en"}`, tok, nil)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 on command run, got %d: %s", recOK.Code, recOK.Body.String())
	}
	var okBody struct {
		OK     bool `json:"ok"`
		Result struct {
			OK   bool   `json:"ok"`
			Exit int    `json:"exit"`
			Text string `json:"text"`
		} `json:"result"`
	}
	if err := json.Unmarshal(recOK.Body.Bytes(), &okBody); err != nil || !okBody.OK || !okBody.Result.OK || okBody.Result.Exit != 0 {
		t.Fatalf("unexpected run response: %v %s", err, recOK.Body.String())
	}
	if !strings.Contains(okBody.Result.Text, "Hello, Bob!") {
		t.Fatalf("expected personalized greeting, got %q", okBody.Result.Text)
	}

	// 4. Bad leaf arguments return HTTP 200 with result.exit=2 and ok=false.
	recBadArgs := post(`{"command":"hello","argv":["--bogus-flag"]}`, tok, nil)
	if recBadArgs.Code != http.StatusOK || !strings.Contains(recBadArgs.Body.String(), `"exit":2`) || !strings.Contains(recBadArgs.Body.String(), `"ok":false`) {
		t.Fatalf("expected HTTP 200 with result.exit=2, got %d: %s", recBadArgs.Code, recBadArgs.Body.String())
	}

	// 5. Unknown command returns HTTP 400 with error + hint.
	recUnknown := post(`{"command":"definitely-not-declared","argv":[]}`, tok, nil)
	if recUnknown.Code != http.StatusBadRequest || !strings.Contains(recUnknown.Body.String(), `"hint"`) {
		t.Fatalf("expected 400 for unknown command, got %d: %s", recUnknown.Code, recUnknown.Body.String())
	}
}

func TestHostDiscoveryRoundtripAndIsolation(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	otherRoot := t.TempDir()

	// Configure an unused high port for fallback probe so it never reaches a real local ihub.
	_ = config.WriteFileAtomic(paths.ConfigFile, []byte("server:\n  host: 127.0.0.1\n  port: 1\n"), 0o644)

	// Not registered yet -> not found.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, ok := DiscoverRunningHost(ctx, paths); ok {
		t.Fatal("expected no running host before WriteHostDiscovery")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pid": os.Getpid(), "config_root": paths.Root})
	}))
	defer srv.Close()

	if err := WriteHostDiscovery(paths, srv.URL); err != nil {
		t.Fatalf("WriteHostDiscovery: %v", err)
	}
	fi, err := os.Stat(paths.RunDir + "/host.json")
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("host.json mode = %v, err = %v (want 0600)", fi, err)
	}

	gotURL, ok := DiscoverRunningHost(ctx, paths)
	if !ok || gotURL != srv.URL {
		t.Fatalf("DiscoverRunningHost = (%q, %v), want (%q, true)", gotURL, ok, srv.URL)
	}

	// Another process's host.json (different PID) must be rejected via /api/health pid match.
	_ = config.WriteFileAtomic(paths.RunDir+"/host.json", []byte(`{"url":"`+srv.URL+`","pid":99999999}`), 0o600)
	if _, ok := DiscoverRunningHost(ctx, paths); ok {
		t.Fatal("expected mismatching PID discovery to be rejected")
	}

	// Mismatched config_root on fallback port must be rejected even with ok health.
	srvOther := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pid": os.Getpid(), "config_root": otherRoot})
	}))
	defer srvOther.Close()
	_ = config.WriteFileAtomic(paths.ConfigFile, []byte("server:\n  host: 127.0.0.1\n  port: 1\n"), 0o644)
	if _, ok := DiscoverRunningHost(ctx, paths); ok {
		t.Fatal("unexpected host after removing valid host.json")
	}

	// RemoveHostDiscovery must NOT delete another process's host.json...
	RemoveHostDiscovery(paths)
	if _, err := os.Stat(paths.RunDir + "/host.json"); err != nil {
		t.Fatalf("expected foreign-PID host.json preserved, stat err=%v", err)
	}
	// ...but removes its own.
	if err := WriteHostDiscovery(paths, srv.URL); err != nil {
		t.Fatal(err)
	}
	RemoveHostDiscovery(paths)
	if _, err := os.Stat(paths.RunDir + "/host.json"); !os.IsNotExist(err) {
		t.Fatalf("expected own host.json removed, stat err=%v", err)
	}
}
