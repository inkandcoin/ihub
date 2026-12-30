package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/server"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestRunPluginCLILocalAndRemoteHost(t *testing.T) {
	root := t.TempDir()
	t.Setenv("IHUB_CONFIG_DIR", root)
	paths := config.ResolvePaths()

	// 1. No running host: builtin links runs locally in-process.
	if code := run([]string{"links", "--json"}); code != 0 {
		t.Fatalf("local links --json exit code = %d, want 0", code)
	}
	// 2. Bad flag -> exit code 2.
	if code := run([]string{"links", "--definitely-bad-flag"}); code != 2 {
		t.Fatalf("bad flag exit code = %d, want 2", code)
	}
	// 3. Unknown plugin command -> exit code 2 (never touches user config).
	if code := run([]string{"not-a-plugin-command-xyz", "foo"}); code != 2 {
		t.Fatalf("unknown command exit code = %d, want 2", code)
	}

	// 4. Start a live HTTP host and advertise it in run/host.json: `ihub links` must route to it.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()
	handler := server.NewHandler(server.Dependencies{
		Mode:      "test",
		Paths:     paths,
		Wall:      wall.NewStore(paths),
		Capsules:  capsule.NewStore(paths.CapsulesDir),
		Clipboard: clipboard.NewStore(paths),
		Plugins:   plugMgr,
	})
	httpSrv := &http.Server{Handler: handler}
	go func() { _ = httpSrv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
	}()

	baseURL := "http://" + ln.Addr().String()
	if err := server.WriteHostDiscovery(paths, baseURL); err != nil {
		t.Fatalf("WriteHostDiscovery: %v", err)
	}
	defer server.RemoveHostDiscovery(paths)

	gotBase, ok := server.DiscoverRunningHost(context.Background(), paths)
	if !ok || gotBase != baseURL {
		t.Fatalf("expected running host discovered, got (%q, %v)", gotBase, ok)
	}
	if code := run([]string{"links", "--json"}); code != 0 {
		t.Fatalf("remote-routed links --json exit code = %d, want 0", code)
	}

	// Ensure the remote /api/commands/run endpoint itself was the executor by calling it directly too.
	tok, _ := server.EnsureManagementToken(paths)
	req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/commands/run",
		jsonBody(map[string]any{"command": "links", "argv": []string{}}))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-IHub-Management-Token", tok)
	resp, err := (&http.Client{Transport: &http.Transport{Proxy: nil}}).Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("direct /api/commands/run failed: err=%v resp=%v", err, resp)
	}
	resp.Body.Close()
}

func jsonBody(v any) *bytes.Reader {
	b, _ := json.Marshal(v)
	return bytes.NewReader(b)
}
