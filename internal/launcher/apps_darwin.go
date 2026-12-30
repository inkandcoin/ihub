//go:build darwin

package launcher

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

// AppEntry describes a locally installed desktop application.
type AppEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// ScanApps lists installed macOS .app bundles for fast launcher search.
func ScanApps() []AppEntry {
	dirs := []string{
		"/Applications",
		"/System/Applications",
		"/System/Applications/Utilities",
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	seen := make(map[string]bool)
	var out []AppEntry
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			if !strings.HasSuffix(strings.ToLower(name), ".app") {
				continue
			}
			stem := strings.TrimSuffix(name, filepath.Ext(name))
			key := strings.ToLower(stem)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, AppEntry{
				Name: stem,
				Path: filepath.Join(dir, name),
			})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out
}

// LaunchApp opens an application bundle via macOS `open`.
func LaunchApp(appPath string) error {
	return exec.Command("open", appPath).Start()
}
