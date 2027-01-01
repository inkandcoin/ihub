//go:build !darwin

package launcher

import "errors"

// AppEntry describes a locally installed desktop application.
type AppEntry struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// ScanApps returns an empty list on headless/non-macOS hosts.
func ScanApps() []AppEntry {
	return []AppEntry{}
}

// LaunchApp is only available on desktop builds with native app support.
func LaunchApp(_ string) error {
	return errors.New("app launching is unsupported on this platform")
}

// AppIconPNG is only supported on macOS.
func AppIconPNG(_ string) ([]byte, error) {
	return nil, errors.New("app icons are unsupported on this platform")
}
