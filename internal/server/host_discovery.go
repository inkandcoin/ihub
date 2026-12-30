package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

// hostDiscoveryFile is written under <config>/run/host.json (0600) while the unified
// HTTP server is up, so terminal `ihub <plugin-cmd>` can execute commands inside the
// already-running host instead of spawning throwaway plugin subprocesses.
type hostDiscoveryFile struct {
	URL string `json:"url"`
	PID int    `json:"pid"`
}

func hostDiscoveryPath(paths config.Paths) string {
	return filepath.Join(paths.RunDir, "host.json")
}

// WriteHostDiscovery records this running host's base URL and PID atomically.
func WriteHostDiscovery(paths config.Paths, baseURL string) error {
	if baseURL == "" {
		return nil
	}
	if err := paths.EnsureLayout(); err != nil {
		return err
	}
	data, err := json.Marshal(hostDiscoveryFile{URL: baseURL, PID: os.Getpid()})
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(hostDiscoveryPath(paths), data, 0o600)
}

// RemoveHostDiscovery removes host.json only if it still belongs to this process.
func RemoveHostDiscovery(paths config.Paths) {
	target := hostDiscoveryPath(paths)
	raw, err := os.ReadFile(target)
	if err != nil {
		return
	}
	var info hostDiscoveryFile
	if json.Unmarshal(raw, &info) == nil && info.PID != os.Getpid() {
		return
	}
	_ = os.Remove(target)
}

// DiscoverRunningHost finds the live ihub HTTP host serving the same config root,
// verified by PID and config_root from /api/health so stale sockets or port reuse never
// route commands to an unrelated process. Returns the base URL (without trailing slash).
func DiscoverRunningHost(ctx context.Context, paths config.Paths) (string, bool) {
	candidates := []string{}
	expectedPIDs := map[string]int{}

	raw, err := os.ReadFile(hostDiscoveryPath(paths))
	if err == nil {
		var info hostDiscoveryFile
		if json.Unmarshal(raw, &info) == nil && info.URL != "" {
			u := strings.TrimRight(strings.TrimSpace(info.URL), "/")
			candidates = append(candidates, u)
			expectedPIDs[u] = info.PID
		}
	}

	// Fallback probe on the configured port (in case host.json is not written yet).
	if cfg, _, err := config.LoadFrom(paths.ConfigFile); err == nil {
		host := cfg.Server.Host
		if host == "" || host == "0.0.0.0" || host == "::" {
			host = "127.0.0.1"
		}
		if cfg.Server.Port > 0 {
			fallback := fmt.Sprintf("http://%s:%d", host, cfg.Server.Port)
			seen := false
			for _, c := range candidates {
				if c == fallback {
					seen = true
					break
				}
			}
			if !seen {
				candidates = append(candidates, fallback)
			}
		}
	}

	// Direct loopback client: never route local discovery through HTTP_PROXY.
	probeClient := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer probeClient.CloseIdleConnections()
	for _, base := range candidates {
		probeCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
		req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, base+"/api/health", nil)
		if err != nil {
			cancel()
			continue
		}
		resp, err := probeClient.Do(req)
		if err != nil {
			cancel()
			continue
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		resp.Body.Close()
		cancel()
		if err != nil || resp.StatusCode != http.StatusOK {
			continue
		}
		var health struct {
			OK         bool   `json:"ok"`
			PID        int    `json:"pid"`
			ConfigRoot string `json:"config_root"`
		}
		if json.Unmarshal(body, &health) != nil || !health.OK || health.ConfigRoot != paths.Root {
			continue
		}
		if wantPID, hasPID := expectedPIDs[base]; hasPID && health.PID != wantPID {
			continue
		}
		return base, true
	}
	return "", false
}
