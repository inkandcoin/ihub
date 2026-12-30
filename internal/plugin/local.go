package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

// localBackend is an in-process plugin backend: the plugin's http.Handler is invoked
// directly in host memory over an http.RoundTripper, with panic isolation and no socket.
type localBackend struct {
	client *http.Client
	proxy  *httputil.ReverseProxy
}

type inProcessTransport struct {
	handler http.Handler
}

func (t *inProcessTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		b, err := io.ReadAll(io.LimitReader(req.Body, 32*1024*1024))
		if err != nil {
			return nil, err
		}
		body = b
	}
	r2 := req.Clone(req.Context())
	r2.Body = io.NopCloser(bytes.NewReader(body))
	r2.ContentLength = int64(len(body))
	r2.RequestURI = ""

	resp, err := runLocalHandler(t.handler, r2)
	if err != nil {
		return nil, err
	}
	resp.Request = req
	return resp, nil
}

func runLocalHandler(h http.Handler, req *http.Request) (resp *http.Response, err error) {
	defer func() {
		if rec := recover(); rec != nil {
			payload, _ := json.Marshal(map[string]any{"ok": false, "error": fmt.Sprintf("plugin panic: %v", rec)})
			resp = &http.Response{
				StatusCode:    http.StatusInternalServerError,
				Status:        "500 Internal Server Error",
				Header:        http.Header{"Content-Type": []string{"application/json; charset=utf-8"}},
				Body:          io.NopCloser(bytes.NewReader(payload)),
				ContentLength: int64(len(payload)),
			}
			err = nil
		}
	}()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Result(), nil
}

func newLocalBackend(h http.Handler) *localBackend {
	transport := &inProcessTransport{handler: h}
	target, _ := url.Parse("http://plugin.local")
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.Transport = transport
	proxy.FlushInterval = -1
	client := &http.Client{Transport: transport, Timeout: 25 * time.Second}
	return &localBackend{client: client, proxy: proxy}
}

// effectiveRuntime resolves the runtime mode for a manifest: only plugins that have a
// registered in-process Go handler may run in-process; others always use a process.
func (m *Manager) effectiveRuntime(mf Manifest, cfgRuntime map[string]string) string {
	if mf.InProcessOnly {
		return "inprocess"
	}
	if _, ok := m.builtins[mf.ID]; !ok {
		return "process"
	}
	if mode, exists := cfgRuntime[mf.ID]; exists && (mode == "inprocess" || mode == "process") {
		return mode
	}
	if mf.DefaultRuntime == "inprocess" {
		return "inprocess"
	}
	return "process"
}

// clientAndProxy returns the transport client and reverse proxy for a plugin's effective
// runtime mode. Switching modes on disk is picked up on the next request without restart.
func (m *Manager) clientAndProxy(ctx context.Context, id, locale string) (*http.Client, *httputil.ReverseProxy, string, error) {
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	d, ok := m.find(id)
	if !ok {
		return nil, nil, "", ErrNotFound
	}
	if disabledSet(cfg.Plugins.Disabled)[id] {
		return nil, nil, "", ErrDisabled
	}
	mode := m.effectiveRuntime(d.manifest, cfg.Plugins.Runtime)

	if mode == "inprocess" {
		b := m.builtins[d.manifest.ID]
		// If a child process for this plugin is currently running, stop it so moving into
		// the host process immediately reclaims its memory.
		m.mu.Lock()
		hasProc := m.running[id] != nil
		lb := m.local[id]
		if lb == nil {
			lb = newLocalBackend(b.newHandler())
			m.local[id] = lb
		}
		m.mu.Unlock()
		if hasProc {
			m.Stop(id)
		}
		return lb.client, lb.proxy, "", nil
	}

	// process mode: drop cached in-process backend handle and use the real subprocess.
	m.mu.Lock()
	delete(m.local, id)
	m.mu.Unlock()
	rp, err := m.ensureRunning(ctx, id, locale)
	if err != nil {
		return nil, nil, "", err
	}
	rp.touch()
	return rp.client, rp.proxy, rp.token, nil
}
