//go:build !darwin || server

package clipboard

// NativeStatus describes platform clipboard watcher & Accessibility state.
type NativeStatus struct {
	Supported   bool `json:"supported"`
	Watching    bool `json:"watching"`
	AXTrusted   bool `json:"ax_trusted"`
	TotalItems  int  `json:"total_items"`
	PinnedItems int  `json:"pinned_items"`
}

// PasteResult reports the outcome of writing back and optionally auto-pasting a clip.
type PasteResult struct {
	OK     bool   `json:"ok"`
	Pasted bool   `json:"pasted"`
	Code   string `json:"code"`
}

// StartWatcher is a no-op in headless server builds or non-macOS hosts.
func StartWatcher(_ *Store) func() {
	return func() {}
}

// WriteAndPaste is handled via browser clipboard in server builds.
func WriteAndPaste(_ *Store, _ Item, _ bool) PasteResult {
	return PasteResult{OK: true, Pasted: false, Code: "copied_web"}
}

// IsAccessibilityTrusted returns false outside macOS desktop builds.
func IsAccessibilityTrusted() bool {
	return false
}

// PromptAccessibility returns false outside macOS desktop builds.
func PromptAccessibility() bool {
	return false
}

// Status returns store counts on headless / non-macOS hosts.
func Status(store *Store) NativeStatus {
	total, pinned := store.Count()
	return NativeStatus{
		Supported:   false,
		Watching:    false,
		AXTrusted:   false,
		TotalItems:  total,
		PinnedItems: pinned,
	}
}
