// Command hello-world is the minimal pure-Go reference plugin for ihub.
// It runs directly on ihub's plugin wire protocol using the shared plugkit
// bootstrap: UDS or loopback TCP transport, X-IHub-Token authentication,
// graceful shutdown and parent-process watchdog.
package main

import (
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/plugkit"
)

func main() {
	mux := http.NewServeMux()

	// Wall tile (declared in manifest.json tiles[].path = "/tile").
	mux.HandleFunc("GET /tile", func(w http.ResponseWriter, r *http.Request) {
		zh := plugkit.IsZh(plugkit.Locale(r))
		title, state := "Hello Plugin", "On-demand active"
		if zh {
			title, state = "示例插件", "按需运行中"
		}
		plugkit.WriteJSON(w, http.StatusOK, map[string]any{
			"title":   title,
			"status":  "ok",
			"summary": fmt.Sprintf("%s · PID %d", state, os.Getpid()),
			"data":    map[string]any{"pid": os.Getpid(), "data_dir": os.Getenv("IHUB_DATA_DIR")},
		})
	})

	// Business API called by the isolated panel and tested by the host gateway.
	mux.HandleFunc("GET /api/ping", func(w http.ResponseWriter, r *http.Request) {
		msg := "Hello from isolated plugin process!"
		if plugkit.IsZh(plugkit.Locale(r)) {
			msg = "来自独立插件进程的问候！"
		}
		if name := strings.TrimSpace(r.URL.Query().Get("name")); name != "" {
			msg = "Hello, " + name + "!"
			if plugkit.IsZh(plugkit.Locale(r)) {
				msg = "你好，" + name + "！"
			}
		}
		plugkit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"message": msg,
			"pid":     os.Getpid(),
			"ts":      time.Now().Unix(),
		})
	})

	// Minimal Server-Sent Events stream example.
	mux.HandleFunc("GET /api/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		flusher, ok := w.(http.Flusher)
		if !ok {
			plugkit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "streaming unsupported"})
			return
		}
		for i := 1; i <= 3; i++ {
			fmt.Fprintf(w, "event: greeting\ndata: {\"seq\":%d,\"pid\":%d}\n\n", i, os.Getpid())
			flusher.Flush()
		}
	})

	// plugkit.Run handles /health, token auth, UDS/TCP listener, signals and orphan watchdog.
	if err := plugkit.Run("hello-world", mux); err != nil {
		panic(err)
	}
}
