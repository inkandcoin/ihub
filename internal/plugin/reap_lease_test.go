package plugin

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

func newLeaseTestManager(t *testing.T) *Manager {
	t.Helper()
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	if err := config.WriteFileAtomic(paths.ConfigFile, []byte("locale: zh-CN\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return &Manager{
		paths:   paths,
		running: make(map[string]*runningPlugin),
	}
}

func injectLeasePlugin(t *testing.T, m *Manager, id string, srv *httptest.Server, idleAfter, idleDur time.Duration) *runningPlugin {
	t.Helper()
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	network, address := "tcp", u.Host
	transport := &http.Transport{
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(dialCtx, network, address)
		},
	}
	t.Cleanup(transport.CloseIdleConnections)
	rp := &runningPlugin{
		id:        id,
		token:     "test-token-" + id,
		network:   network,
		address:   address,
		transport: transport,
		// Use a long client timeout to prove the 2s lease probe cap overrides it.
		client:    &http.Client{Transport: transport, Timeout: 25 * time.Second},
		idleAfter: idleAfter,
		lastUsed:  time.Now().Add(-idleDur),
		done:      make(chan struct{}),
	}
	m.running[id] = rp
	return rp
}

func isRunning(m *Manager, id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.running[id]
	return ok
}

func TestReapIdleBusyLeaseKeepsAndRenews(t *testing.T) {
	m := newLeaseTestManager(t)
	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" || r.Method != http.MethodGet {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("X-IHub-Token") != "test-token-busy-1" {
			t.Errorf("unexpected token header: %q", r.Header.Get("X-IHub-Token"))
		}
		if r.Header.Get("X-IHub-Locale") != "zh-CN" {
			t.Errorf("unexpected locale header: %q", r.Header.Get("X-IHub-Locale"))
		}
		probes.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"busy":true}`))
	}))
	defer srv.Close()

	rp := injectLeasePlugin(t, m, "busy-1", srv, 150*time.Millisecond, time.Second)
	m.reapIdle()

	if !isRunning(m, "busy-1") {
		t.Fatal("busy plugin must not be reaped")
	}
	if got := rp.idleFor(); got >= rp.idleAfter {
		t.Fatalf("expected lastUsed renewed, still idle for %v", got)
	}
	if probes.Load() != 1 {
		t.Fatalf("expected 1 probe, got %d", probes.Load())
	}

	// Renewed lease must not be re-probed in a tight loop before idleAfter elapses...
	m.reapIdle()
	if probes.Load() != 1 || !isRunning(m, "busy-1") {
		t.Fatalf("expected no immediate re-probe, probes=%d running=%v", probes.Load(), isRunning(m, "busy-1"))
	}

	// ...but once idle again, subsequent reaper ticks probe again.
	time.Sleep(200 * time.Millisecond)
	m.reapIdle()
	if probes.Load() != 2 || !isRunning(m, "busy-1") {
		t.Fatalf("expected re-probe after idle interval, probes=%d running=%v", probes.Load(), isRunning(m, "busy-1"))
	}
}

func TestReapIdleBackwardsCompatibleAndFalseBusy(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{"busy_false", http.StatusOK, `{"ok":true,"busy":false}`},
		{"missing_busy_legacy", http.StatusOK, `{"ok":true}`},
		{"busy_string_type_mismatch", http.StatusOK, `{"ok":true,"busy":"true"}`},
		{"non_200_with_busy_true", http.StatusServiceUnavailable, `{"ok":false,"busy":true}`},
		{"non_json", http.StatusOK, `<html>not json</html>`},
		{"null_json", http.StatusOK, `null`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := newLeaseTestManager(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			injectLeasePlugin(t, m, "p1", srv, time.Second, 5*time.Second)
			m.reapIdle()
			if isRunning(m, "p1") {
				t.Fatalf("plugin must be reaped for case %s", tc.name)
			}
		})
	}
}

func TestReapIdleUnreachableAndTimeoutReapWithin2s(t *testing.T) {
	m := newLeaseTestManager(t)
	// Unreachable plugin (server already closed).
	closedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	injectLeasePlugin(t, m, "dead-conn", closedSrv, time.Second, 5*time.Second)
	closedSrv.Close()

	// Hanging plugin ignoring the context cancellation in handler write.
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(5 * time.Second):
			_, _ = w.Write([]byte(`{"busy":true}`))
		case <-r.Context().Done():
		}
	}))
	defer slowSrv.Close()
	injectLeasePlugin(t, m, "slow", slowSrv, time.Second, 5*time.Second)

	start := time.Now()
	m.reapIdle()
	elapsed := time.Since(start)

	if isRunning(m, "dead-conn") || isRunning(m, "slow") {
		t.Fatal("unreachable and timing-out plugins must be reaped")
	}
	if elapsed >= 3*time.Second {
		t.Fatalf("reapIdle took %v, expected bounded by ~2s probe timeout", elapsed)
	}
}

func TestReapIdleTouchDuringProbeNotKilled(t *testing.T) {
	m := newLeaseTestManager(t)
	started := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = w.Write([]byte(`{"ok":true,"busy":false}`))
	}))
	defer srv.Close()

	// idleAfter 1h, lastUsed 2h ago -> idle candidate.
	rp := injectLeasePlugin(t, m, "p1", srv, time.Hour, 2*time.Hour)

	doneReap := make(chan struct{})
	go func() {
		m.reapIdle()
		close(doneReap)
	}()
	<-started
	// Normal business request touches the instance while /health probe is in flight.
	rp.touch()
	close(release)
	<-doneReap

	if !isRunning(m, "p1") {
		t.Fatal("plugin touched during probe must not be reaped")
	}
}

func TestReapIdleReplacedInstanceDuringProbeNotKilled(t *testing.T) {
	m := newLeaseTestManager(t)
	started := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = w.Write([]byte(`{"ok":true,"busy":false}`))
	}))
	defer srv.Close()

	injectLeasePlugin(t, m, "p1", srv, time.Second, 5*time.Second)

	doneReap := make(chan struct{})
	go func() {
		m.reapIdle()
		close(doneReap)
	}()
	<-started

	// Replace with a brand-new running instance under the same ID.
	freshSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"busy":true}`))
	}))
	defer freshSrv.Close()
	fresh := injectLeasePlugin(t, m, "p1", freshSrv, time.Hour, 0)
	close(release)
	<-doneReap

	if !isRunning(m, "p1") || m.running["p1"] != fresh {
		t.Fatal("replacement instance must not be reaped by stale probe")
	}
}
