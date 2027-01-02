package launcher

import (
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestPopoutGeometryRoundtripAndNormalization(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	if SanitizePopoutStateKey("../evil") != "" {
		t.Fatal("path traversal state key must be rejected")
	}
	if SanitizePopoutStateKey("sticky-notes:42") != "sticky-notes:42" {
		t.Fatal("valid state key rejected")
	}

	norm := NormalizePopoutOptions(PopoutOptions{
		URL:       "http://sticky-notes.ihub.localhost:8790/card.html?id=42",
		Width:     290,
		Height:    310,
		Frameless: true,
		StateKey:  "sticky-notes:42",
	})
	if norm.Width != 290 || norm.Height != 310 || norm.MinWidth != 220 || norm.MinHeight != 180 || norm.AlwaysOnTop == nil || !*norm.AlwaysOnTop {
		t.Fatalf("unexpected normalized popout options: %+v", norm)
	}

	want := PopoutGeometry{X: 120, Y: 80, Width: 300, Height: 340, AlwaysOnTop: false, HasPos: true}
	if err := SavePopoutGeometry(paths, "sticky-notes:42", want); err != nil {
		t.Fatalf("SavePopoutGeometry failed: %v", err)
	}
	got, ok := LoadPopoutGeometry(paths, "sticky-notes:42")
	if !ok || got != want {
		t.Fatalf("geometry roundtrip mismatch: ok=%v got=%+v want=%+v", ok, got, want)
	}
}
