//go:build darwin

package launcher

import (
	"sync"

	"github.com/ebitengine/purego"
)

type cgPoint struct {
	X float64
	Y float64
}

type cgSize struct {
	Width  float64
	Height float64
}

type cgRect struct {
	Origin cgPoint
	Size   cgSize
}

var (
	cgScreenOnce sync.Once
	cgDisplays   func(uint32, *uint32, *uint32) int32
	cgBounds     func(uint32) cgRect
)

// widgetWorkAreas returns active display work areas in top-left global DIP coordinates
// (origin of the primary display is (0,0)). CoreGraphics display queries are thread-safe.
func widgetWorkAreas() []widgetRect {
	cgScreenOnce.Do(func() {
		lib, err := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY|purego.RTLD_GLOBAL)
		if err != nil {
			return
		}
		purego.RegisterLibFunc(&cgDisplays, lib, "CGGetActiveDisplayList")
		purego.RegisterLibFunc(&cgBounds, lib, "CGDisplayBounds")
	})
	if cgDisplays == nil || cgBounds == nil {
		return nil
	}
	var ids [16]uint32
	var count uint32
	if cgDisplays(16, &ids[0], &count) != 0 || count == 0 {
		return nil
	}
	areas := make([]widgetRect, 0, count)
	for i := uint32(0); i < count; i++ {
		b := cgBounds(ids[i])
		// Leave 28px top inset for the menu bar so widgets never sit underneath it.
		areas = append(areas, widgetRect{
			X:      int(b.Origin.X),
			Y:      int(b.Origin.Y) + 28,
			Width:  int(b.Size.Width),
			Height: int(b.Size.Height) - 28,
		})
	}
	return areas
}
