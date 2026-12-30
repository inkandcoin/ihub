// Package kit provides the shared bootstrap for ihub's standalone Go plugins:
// IHUB_LISTEN (UDS / loopback TCP) transport, X-IHub-Token auth, SIGTERM shutdown,
// wall cell wire types, and bilingual text helpers.
package plugkit

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

// Block is one label -> value metric chip on a wall card.
type Block struct {
	Label     string `json:"label"`
	Value     string `json:"value"`
	Tone      string `json:"tone,omitempty"`
	ValueOnly bool   `json:"valueOnly,omitempty"`
}

// DetailItem is one row inside a wall card.
type DetailItem struct {
	Text        string `json:"text"`
	Href        string `json:"href,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Description string `json:"description,omitempty"`
	HrefLAN     string `json:"href_lan,omitempty"`
	HrefWAN     string `json:"href_wan,omitempty"`
}

// SourceError describes an upstream failure without faking green.
type SourceError struct {
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
}

// Cell matches the multi-cell batch wire format understood by internal/plugin.
type Cell struct {
	ID          string       `json:"id,omitempty"`
	Title       string       `json:"title"`
	Status      string       `json:"status"`
	Summary     string       `json:"summary"`
	Href        string       `json:"href,omitempty"`
	Zone        string       `json:"zone,omitempty"`
	Order       int          `json:"order,omitempty"`
	StaleAfter  int          `json:"stale_after,omitempty"`
	Source      string       `json:"source,omitempty"`
	Icon        string       `json:"icon,omitempty"`
	Variant     string       `json:"variant,omitempty"`
	Abbr        string       `json:"abbr,omitempty"`
	MaxBlocks   int          `json:"max_blocks,omitempty"`
	Detail      []DetailItem `json:"detail,omitempty"`
	Blocks      []Block      `json:"blocks,omitempty"`
	SourceError *SourceError `json:"source_error,omitempty"`
	UpdatedAt   int64        `json:"updated_at"`
}

// ConfigRoot returns the host config root (IHUB_CONFIG_DIR > ~/.ihub).
func ConfigRoot() string {
	return config.ResolveRoot()
}

// CacheDir returns the plugin's cache directory, creating it on demand.
func CacheDir() string {
	dir := os.Getenv("IHUB_CACHE_DIR")
	if dir == "" {
		dir = filepath.Join(ConfigRoot(), "cache", "plugins", os.Getenv("IHUB_PLUGIN_ID"))
	}
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

// Locale resolves the request locale from the gateway header or query string.
func Locale(r *http.Request) string {
	if v := strings.TrimSpace(r.Header.Get("X-IHub-Locale")); v != "" {
		return v
	}
	if v := strings.TrimSpace(r.URL.Query().Get("locale")); v != "" {
		return v
	}
	if v := strings.TrimSpace(os.Getenv("IHUB_LOCALE")); v != "" {
		return v
	}
	return "zh-CN"
}

// IsZh reports whether a locale string is Simplified Chinese.
func IsZh(locale string) bool {
	return strings.HasPrefix(strings.ToLower(locale), "zh")
}

// Clip truncates s to at most limit runes (adding an ellipsis when cut).
func Clip(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:max(0, limit-1)]) + "…"
}

// WhenText formats a timestamp like legacy wall rows: HH:MM / 昨天 HH:MM / MM-DD HH:MM.
func WhenText(ts float64, locale string) string {
	dt := time.Unix(int64(ts), 0).In(time.Local)
	now := time.Now().In(time.Local)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.Local)
	day := time.Date(dt.Year(), dt.Month(), dt.Day(), 0, 0, 0, 0, time.Local)
	switch int(today.Sub(day).Hours() / 24) {
	case 0:
		return dt.Format("15:04")
	case 1:
		prefix := "Yesterday "
		if IsZh(locale) {
			prefix = "昨天 "
		}
		return prefix + dt.Format("15:04")
	default:
		return dt.Format("01-02 15:04")
	}
}

// SafeURL strips userinfo and query/fragment so URLs never leak secrets in card source fields.
func SafeURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

// StripUserinfo removes user:pass@ from a URL while keeping the query string.
func StripUserinfo(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = nil
	return u.String()
}

// WriteJSON writes a JSON response with the given status.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// DecodeJSON decodes a bounded JSON request body into dst.
func DecodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(dst); err != nil {
		WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return false
	}
	return true
}

// DirectClient returns an HTTP client that never uses environment proxies.
func DirectClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:               nil,
			MaxIdleConns:        32,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     60 * time.Second,
			TLSHandshakeTimeout: 6 * time.Second,
		},
	}
}

// Run starts the plugin HTTP server on IHUB_LISTEN with X-IHub-Token authentication,
// request panic recovery, a standard GET /health readiness endpoint and a parent-death
// watchdog, blocking until shutdown. Accepts any http.Handler.
func Run(name string, h http.Handler) error {
	token := strings.TrimSpace(os.Getenv("IHUB_TOKEN"))
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("[%s] panic on %s: %v", name, r.URL.Path, rec)
				WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": fmt.Sprint(rec)})
			}
		}()
		if token != "" {
			got := r.Header.Get("X-IHub-Token")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				WriteJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
				return
			}
		}
		if r.Method == http.MethodGet && r.URL.Path == "/health" {
			WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "plugin": name})
			return
		}
		h.ServeHTTP(w, r)
	})

	listenURI := strings.TrimSpace(os.Getenv("IHUB_LISTEN"))
	if listenURI == "" {
		listenURI = "tcp://127.0.0.1:0"
	}
	var ln net.Listener
	var err error
	var unixSockPath string
	var unixSockFi os.FileInfo
	removeOwnSocket := func() {
		removeSocketIfSameFile(unixSockPath, unixSockFi)
	}
	defer removeOwnSocket()
	switch {
	case strings.HasPrefix(listenURI, "unix://"):
		sockPath := strings.TrimPrefix(listenURI, "unix://")
		_ = os.MkdirAll(filepath.Dir(sockPath), 0o755)
		_ = os.Remove(sockPath)
		ln, err = net.Listen("unix", sockPath)
		if err == nil {
			_ = os.Chmod(sockPath, 0o600)
			if ul, ok := ln.(*net.UnixListener); ok {
				ul.SetUnlinkOnClose(false)
			}
			unixSockPath = sockPath
			unixSockFi, _ = os.Stat(sockPath)
		}
	case strings.HasPrefix(listenURI, "tcp://"):
		addr := strings.TrimPrefix(listenURI, "tcp://")
		ln, err = net.Listen("tcp", addr)
		if err == nil {
			_, port, _ := net.SplitHostPort(ln.Addr().String())
			fmt.Printf("{\"addr\":\"127.0.0.1:%s\"}\n", port)
			_ = os.Stdout.Sync()
		}
	default:
		err = errors.New("unsupported IHUB_LISTEN scheme: " + listenURI)
	}
	if err != nil {
		return err
	}

	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		<-ctx.Done()
		shCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shCtx)
	}()

	// Parent-death watchdog: if the host exits (even via SIGKILL), self-exit so no
	// orphaned plugin processes accumulate on the machine.
	initialPPID := os.Getppid()
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			if ppid := os.Getppid(); initialPPID != 1 && ppid != initialPPID {
				removeOwnSocket()
				os.Exit(0)
			}
		}
	}()

	log.Printf("[%s] listening on %s", name, listenURI)
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func migrateLegacyFile(target, legacy string) {
	if target == legacy {
		return
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		return
	}
	if fi, err := os.Stat(legacy); err != nil || fi.IsDir() {
		return
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err == nil {
		_ = os.Rename(legacy, target)
	}
}

// DataPath resolves a plugin's persistent file under its data directory, migrating legacy root files.
func DataPath(pluginID, fileName string) string {
	dir := strings.TrimSpace(os.Getenv("IHUB_DATA_DIR"))
	if dir == "" {
		dir = filepath.Join(ConfigRoot(), "data", pluginID)
	}
	target := filepath.Join(dir, fileName)
	migrateLegacyFile(target, filepath.Join(ConfigRoot(), fileName))
	return target
}

// removeSocketIfSameFile unlinks sockPath only if it still refers to the listener's own inode,
// so a stale process shutting down never deletes a newer instance's freshly bound socket file.
func removeSocketIfSameFile(sockPath string, fi os.FileInfo) {
	if sockPath == "" || fi == nil {
		return
	}
	cur, err := os.Lstat(sockPath)
	if err == nil && os.SameFile(fi, cur) {
		_ = os.Remove(sockPath)
	}
}
