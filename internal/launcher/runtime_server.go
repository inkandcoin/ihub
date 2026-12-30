//go:build server

package launcher

import (
	"log"
	"net/http"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// DesktopCallbacks is a no-op hook set in headless server builds.
type DesktopCallbacks struct {
	OpenWall            func()
	CloseWall           func()
	OpenWidget          func()
	OpenLauncher        func()
	HideLauncher        func()
	SetLauncherPinned   func(bool)
	SetWidgetAlwaysOnTop func(bool)
}

// RunDesktop delegates to the official Wails v3 Server Build in -tags server binaries.
func RunDesktop(cfg config.Config, _ string, buildHandler func(cb DesktopCallbacks) http.Handler) error {
	handler := buildHandler(DesktopCallbacks{})
	return RunServer(cfg.Server.Host, cfg.Server.Port, handler)
}

// RunServer runs the official Wails v3 Server Build (-tags server) with zero GUI dependencies.
func RunServer(host string, port int, handler http.Handler) error {
	if host == "" {
		host = "127.0.0.1"
	}
	if port <= 0 {
		port = config.DefaultPort
	}
	log.Printf("[ihub] Wails v3 Server Build listening on http://%s:%d", host, port)
	app := application.New(application.Options{
		Name: "ihub",
		Server: application.ServerOptions{
			Host: host,
			Port: port,
			// Allow isolated plugin panel subdomains (<id>.plugins.localhost) on loopback binds.
			WebSocketOriginPatterns: []string{
				"*.plugins.localhost",
				"*.plugins.localhost:*",
			},
		},
		Assets: application.AssetOptions{
			Handler: handler,
		},
	})
	return app.Run()
}
