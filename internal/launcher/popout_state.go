package launcher

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/inkandcoin/ihub/internal/config"
)

// PopoutOptions describes how a floating pop-out WebView window should be created.
// All fields except URL are optional; zero values fall back to host defaults.
type PopoutOptions struct {
	URL         string `json:"url"`
	Title       string `json:"title,omitempty"`
	Width       int    `json:"width,omitempty"`
	Height      int    `json:"height,omitempty"`
	MinWidth    int    `json:"min_width,omitempty"`
	MinHeight   int    `json:"min_height,omitempty"`
	AlwaysOnTop *bool  `json:"always_on_top,omitempty"`
	Frameless   bool   `json:"frameless,omitempty"`
	StateKey    string `json:"state_key,omitempty"`
}

// PopoutGeometry records a pop-out window's last position, size, and pin state.
type PopoutGeometry struct {
	X           int  `json:"x"`
	Y           int  `json:"y"`
	Width       int  `json:"width"`
	Height      int  `json:"height"`
	AlwaysOnTop bool `json:"always_on_top"`
	HasPos      bool `json:"has_pos"`
}

const maxPopoutGeometryEntries = 200

var popoutGeomMu sync.Mutex

// SanitizePopoutStateKey normalizes an optional state_key to safe identifier characters.
func SanitizePopoutStateKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 96 {
		return ""
	}
	for _, r := range s {
		ok := (r >= 'a' && r <= 'z') ||
			(r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') ||
			r == '-' || r == '_' || r == '.' || r == ':'
		if !ok {
			return ""
		}
	}
	return s
}

// NormalizePopoutOptions applies sensible bounds and defaults to pop-out window options.
func NormalizePopoutOptions(opts PopoutOptions) PopoutOptions {
	out := opts
	out.URL = strings.TrimSpace(out.URL)
	out.Title = strings.TrimSpace(out.Title)
	out.StateKey = SanitizePopoutStateKey(out.StateKey)
	if out.Width <= 0 {
		out.Width = 480
	}
	if out.Width < 200 {
		out.Width = 200
	} else if out.Width > 1600 {
		out.Width = 1600
	}
	if out.Height <= 0 {
		out.Height = 560
	}
	if out.Height < 180 {
		out.Height = 180
	} else if out.Height > 1200 {
		out.Height = 1200
	}
	if out.MinWidth <= 0 {
		if out.Frameless {
			out.MinWidth = 220
		} else {
			out.MinWidth = 320
		}
	}
	if out.MinWidth > out.Width {
		out.MinWidth = out.Width
	}
	if out.MinHeight <= 0 {
		if out.Frameless {
			out.MinHeight = 180
		} else {
			out.MinHeight = 280
		}
	}
	if out.MinHeight > out.Height {
		out.MinHeight = out.Height
	}
	if out.AlwaysOnTop == nil {
		d := true
		out.AlwaysOnTop = &d
	}
	return out
}

func popoutGeometryPath(paths config.Paths) string {
	return filepath.Join(paths.StateDir, "popout_geometry.json")
}

// LoadPopoutGeometry reads the last saved geometry for stateKey from state/popout_geometry.json.
func LoadPopoutGeometry(paths config.Paths, stateKey string) (PopoutGeometry, bool) {
	key := SanitizePopoutStateKey(stateKey)
	if key == "" {
		return PopoutGeometry{}, false
	}
	popoutGeomMu.Lock()
	defer popoutGeomMu.Unlock()

	raw, err := os.ReadFile(popoutGeometryPath(paths))
	if err != nil {
		return PopoutGeometry{}, false
	}
	var all map[string]PopoutGeometry
	if err := json.Unmarshal(raw, &all); err != nil {
		return PopoutGeometry{}, false
	}
	g, ok := all[key]
	return g, ok
}

// SavePopoutGeometry atomically persists geometry for stateKey in state/popout_geometry.json.
func SavePopoutGeometry(paths config.Paths, stateKey string, geom PopoutGeometry) error {
	key := SanitizePopoutStateKey(stateKey)
	if key == "" {
		return nil
	}
	popoutGeomMu.Lock()
	defer popoutGeomMu.Unlock()

	path := popoutGeometryPath(paths)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	all := make(map[string]PopoutGeometry)
	if raw, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(raw, &all)
	}
	all[key] = geom
	if len(all) > maxPopoutGeometryEntries {
		for k := range all {
			if k == key {
				continue
			}
			delete(all, k)
			if len(all) <= maxPopoutGeometryEntries {
				break
			}
		}
	}
	encoded, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "popout-geom-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(append(encoded, '\n')); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return os.Rename(tmpName, path)
}
