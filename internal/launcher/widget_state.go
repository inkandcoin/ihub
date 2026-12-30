package launcher

import (
	"encoding/json"
	"os"

	"github.com/inkandcoin/ihub/internal/config"
)

// widgetWindowState is machine-written UI state for the pinned floating wall window.
// Stored under ~/.ihub/state/widget-window.json (never in ihub.yaml).
type widgetWindowState struct {
	X           int  `json:"x"`
	Y           int  `json:"y"`
	Width       int  `json:"width"`
	Height      int  `json:"height"`
	AlwaysOnTop bool `json:"always_on_top"`
	HasPosition bool `json:"has_position"`
}

type widgetRect struct {
	X      int
	Y      int
	Width  int
	Height int
}

func defaultWidgetState() widgetWindowState {
	return widgetWindowState{Width: 560, Height: 720, AlwaysOnTop: true}
}

func loadWidgetState(path string) widgetWindowState {
	st := defaultWidgetState()
	raw, err := os.ReadFile(path)
	if err == nil {
		_ = json.Unmarshal(raw, &st)
	}
	st.Width = clampInt(st.Width, 380, 1920)
	st.Height = clampInt(st.Height, 320, 1440)
	return st
}

func saveWidgetState(path string, st widgetWindowState) error {
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(path, append(raw, '\n'), 0o644)
}

// placeWidgetRect computes window placement: restores a saved position clamped into a
// current work area, or defaults to the top-right corner of the primary work area.
func placeWidgetRect(st widgetWindowState, areas []widgetRect) widgetRect {
	w := clampInt(st.Width, 380, 1920)
	h := clampInt(st.Height, 320, 1440)
	if len(areas) == 0 {
		return widgetRect{X: 80, Y: 72, Width: w, Height: h}
	}

	// Pick the work area the saved window overlaps most (fallback to primary work area).
	target := areas[0]
	if st.HasPosition {
		bestOverlap := 0
		for _, a := range areas {
			ov := overlapArea(widgetRect{X: st.X, Y: st.Y, Width: w, Height: h}, a)
			if ov > bestOverlap {
				bestOverlap = ov
				target = a
			}
		}
	}
	if w > target.Width-24 {
		w = target.Width - 24
	}
	if h > target.Height-24 {
		h = target.Height - 24
	}
	if w < 300 {
		w = 300
	}
	if h < 260 {
		h = 260
	}

	if !st.HasPosition {
		return widgetRect{
			X:      target.X + target.Width - w - 36,
			Y:      target.Y + 52,
			Width:  w,
			Height: h,
		}
	}

	x := clampInt(st.X, target.X+4, target.X+target.Width-w-4)
	y := clampInt(st.Y, target.Y+4, target.Y+target.Height-h-4)
	// If screen is smaller than minimum margins, keep top-left inside work area.
	if x < target.X {
		x = target.X
	}
	if y < target.Y {
		y = target.Y
	}
	return widgetRect{X: x, Y: y, Width: w, Height: h}
}

func overlapArea(a, b widgetRect) int {
	x1 := maxIntLauncher(a.X, b.X)
	y1 := maxIntLauncher(a.Y, b.Y)
	x2 := minIntLauncher(a.X+a.Width, b.X+b.Width)
	y2 := minIntLauncher(a.Y+a.Height, b.Y+b.Height)
	if x2 <= x1 || y2 <= y1 {
		return 0
	}
	return (x2 - x1) * (y2 - y1)
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func minIntLauncher(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxIntLauncher(a, b int) int {
	if a > b {
		return a
	}
	return b
}
