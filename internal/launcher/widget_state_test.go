package launcher

import (
	"path/filepath"
	"testing"
)

func TestWidgetStatePersistenceAndClamping(t *testing.T) {
	p := filepath.Join(t.TempDir(), "state", "widget-window.json")
	st := defaultWidgetState()
	if !st.AlwaysOnTop || st.Width != 560 {
		t.Fatalf("unexpected defaults: %+v", st)
	}
	st.X, st.Y, st.HasPosition = 9000, -500, true
	if err := saveWidgetState(p, st); err != nil {
		t.Fatal(err)
	}
	loaded := loadWidgetState(p)
	if loaded.X != 9000 || loaded.Y != -500 || !loaded.HasPosition || !loaded.AlwaysOnTop {
		t.Fatalf("roundtrip mismatch: %+v", loaded)
	}

	areas := []widgetRect{{X: 0, Y: 25, Width: 1440, Height: 875}}
	r := placeWidgetRect(loaded, areas)
	if r.X+r.Width > 1440 || r.Y < 25 || r.Width > 1440 {
		t.Fatalf("offscreen clamp failed: %+v", r)
	}

	// Unplugged monitor: saved position on removed screen falls back into primary work area.
	moved := loaded
	moved.X, moved.Y = -4000, 200
	r2 := placeWidgetRect(moved, areas)
	if r2.X < 0 || r2.X+r2.Width > 1440 {
		t.Fatalf("unplugged screen clamp failed: %+v", r2)
	}

	// First run lands in top-right corner of work area with margin.
	first := placeWidgetRect(defaultWidgetState(), areas)
	if first.X != 1440-first.Width-36 || first.Y != 25+52 {
		t.Fatalf("default corner placement mismatch: %+v", first)
	}
}
