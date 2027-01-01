//go:build darwin

package launcher

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego/objc"
)

type iconCGPoint struct{ X, Y float64 }
type iconCGSize struct{ Width, Height float64 }
type iconCGRect struct {
	Origin iconCGPoint
	Size   iconCGSize
}

var (
	iconSelPoolAlloc   = objc.RegisterName("alloc")
	iconSelPoolInit    = objc.RegisterName("init")
	iconSelPoolDrain   = objc.RegisterName("drain")
	iconSelStrUTF8     = objc.RegisterName("stringWithUTF8String:")
	iconSelSharedWS    = objc.RegisterName("sharedWorkspace")
	iconSelIconForFile = objc.RegisterName("iconForFile:")
	iconSelInitSize    = objc.RegisterName("initWithSize:")
	iconSelLockFocus   = objc.RegisterName("lockFocus")
	iconSelUnlockFocus = objc.RegisterName("unlockFocus")
	iconSelRelease     = objc.RegisterName("release")
	iconSelDraw        = objc.RegisterName("drawInRect:fromRect:operation:fraction:")
	iconSelTIFF        = objc.RegisterName("TIFFRepresentation")
	iconSelRepWithData = objc.RegisterName("imageRepWithData:")
	iconSelPNGForType  = objc.RegisterName("representationUsingType:properties:")
	iconSelDictionary  = objc.RegisterName("dictionary")
	iconSelLength      = objc.RegisterName("length")
	iconSelBytes       = objc.RegisterName("bytes")

	iconExtractMu sync.Mutex
	iconCacheMu   sync.RWMutex
	iconCache     = map[string][]byte{}
)

const iconCacheMaxEntries = 512

// AppIconPNG returns a 64x64 PNG icon for a local .app bundle, cached in memory.
func AppIconPNG(appPath string) ([]byte, error) {
	clean := filepath.Clean(strings.TrimSpace(appPath))
	if !strings.HasSuffix(strings.ToLower(clean), ".app") {
		return nil, errors.New("path must point to a .app bundle")
	}
	st, err := os.Stat(clean)
	if err != nil || !st.IsDir() {
		return nil, errors.New("application bundle not found")
	}

	iconCacheMu.RLock()
	cached, ok := iconCache[clean]
	iconCacheMu.RUnlock()
	if ok {
		return cached, nil
	}

	iconExtractMu.Lock()
	pngBytes := renderAppIconPNG(clean)
	iconExtractMu.Unlock()
	if len(pngBytes) == 0 {
		return nil, errors.New("icon unavailable")
	}

	iconCacheMu.Lock()
	if len(iconCache) < iconCacheMaxEntries {
		iconCache[clean] = pngBytes
	}
	iconCacheMu.Unlock()
	return pngBytes, nil
}

func renderAppIconPNG(appPath string) []byte {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	pool := objc.ID(objc.GetClass("NSAutoreleasePool")).Send(iconSelPoolAlloc).Send(iconSelPoolInit)
	defer pool.Send(iconSelPoolDrain)

	pathStr := objc.ID(objc.GetClass("NSString")).Send(iconSelStrUTF8, appPath)
	ws := objc.ID(objc.GetClass("NSWorkspace")).Send(iconSelSharedWS)
	img := ws.Send(iconSelIconForFile, pathStr)
	if img == 0 {
		return nil
	}

	const size = 64.0
	out := objc.ID(objc.GetClass("NSImage")).Send(iconSelPoolAlloc).Send(iconSelInitSize, iconCGSize{size, size})
	if out == 0 {
		return nil
	}
	defer out.Send(iconSelRelease)
	out.Send(iconSelLockFocus)
	bounds := iconCGRect{Size: iconCGSize{size, size}}
	// NSCompositingOperationSourceOver == 2
	img.Send(iconSelDraw, bounds, iconCGRect{}, uint64(2), float64(1.0))
	out.Send(iconSelUnlockFocus)

	tiff := out.Send(iconSelTIFF)
	if tiff == 0 {
		return nil
	}
	rep := objc.ID(objc.GetClass("NSBitmapImageRep")).Send(iconSelRepWithData, tiff)
	if rep == 0 {
		return nil
	}
	// NSBitmapImageFileTypePNG == 4
	pngData := rep.Send(iconSelPNGForType, uint64(4), objc.ID(objc.GetClass("NSDictionary")).Send(iconSelDictionary))
	if pngData == 0 {
		return nil
	}
	n := objc.Send[uint64](pngData, iconSelLength)
	if n == 0 || n > 4*1024*1024 {
		return nil
	}
	ptr := objc.Send[*byte](pngData, iconSelBytes)
	if ptr == nil {
		return nil
	}
	return append([]byte(nil), unsafe.Slice(ptr, int(n))...)
}
