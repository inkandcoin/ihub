//go:build server

package launcher

import (
	"fmt"
	"log"
	"net/http"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// DesktopCallbacks is a no-op hook set in headless server builds.
type DesktopCallbacks struct {
	BaseURL              string
	OpenWall             func()
	CloseWall            func()
	OpenWidget           func()
	OpenPopout           func(PopoutOptions)
	SetPopoutPinned      func(targetURL string, alwaysOnTop bool) bool
	ClosePopout          func(targetURL string) bool
	OpenLauncher         func()
	HideLauncher         func()
	SetLauncherPinned    func(bool)
	SetWidgetAlwaysOnTop func(bool)
	ReloadShortcuts      func(map[string]string)
	RefreshTrayStatus    func()
}

// RunDesktop delegates to the official Wails v3 Server Build in -tags server binaries.
func RunDesktop(cfg config.Config, _ string, buildHandler func(cb DesktopCallbacks) http.Handler) error {
	host := cfg.Server.Host
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	port := cfg.Server.Port
	if port <= 0 {
		port = config.DefaultPort
	}
	handler := buildHandler(DesktopCallbacks{BaseURL: fmt.Sprintf("http://%s:%d", host, port)})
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
			// Allow isolated plugin panel subdomains (<id>.ihub.localhost) on loopback binds.
			WebSocketOriginPatterns: []string{
				"*.ihub.localhost",
				"*.ihub.localhost:*",
			},
		},
		Assets: application.AssetOptions{
			Handler: handler,
		},
	})
	return app.Run()
}
