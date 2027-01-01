//go:build darwin && !server

package launcher

import (
	"log"
	"sync"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
)

// AudioComponentDescription mirrors AudioToolbox's AudioComponentDescription (5 x UInt32).
type audioComponentDescription struct {
	componentType         uint32
	componentSubType      uint32
	componentManufacturer uint32
	componentFlags        uint32
	componentFlagsMask    uint32
}

var (
	audioToolboxOnce sync.Once
	audioFindNext    func(comp unsafe.Pointer, desc *audioComponentDescription) unsafe.Pointer
	audioToolboxErr  error
)

// warmSystemAudioComponents enumerates CoreAudio components on a background goroutine.
//
// First-time CoreAudio component enumeration triggers launchd's AudioComponentRegistrar
// and its Rosetta CarbonComponentScanner cold scan (typically ~2.4-2.6s). When this is
// first touched by a freshly spawned WKWebView on the hotkey critical path, it blocks
// WebContent's first meaningful paint. Running it once in the background at app startup
// moves that one-time scan off the user-visible launch path at zero steady-state WebView cost.
func warmSystemAudioComponents() {
	audioToolboxOnce.Do(func() {
		lib, err := purego.Dlopen("/System/Library/Frameworks/AudioToolbox.framework/AudioToolbox", purego.RTLD_LAZY|purego.RTLD_LOCAL)
		if err != nil {
			audioToolboxErr = err
			return
		}
		purego.RegisterLibFunc(&audioFindNext, lib, "AudioComponentFindNext")
	})
	if audioToolboxErr != nil || audioFindNext == nil {
		return
	}

	start := time.Now()
	var desc audioComponentDescription // all zero = wildcard match
	var comp unsafe.Pointer
	count := 0
	for count < 2048 {
		next := audioFindNext(comp, &desc)
		if next == nil || next == comp {
			break
		}
		count++
		comp = next
	}
	log.Printf("[ihub] prewarmed CoreAudio components (%d) in %v", count, time.Since(start).Round(time.Millisecond))
}
