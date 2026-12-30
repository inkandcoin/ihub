package clipboard

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestStoreRecordClassifyDedupPinImageAndClear(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	store := NewStore(paths)

	// Classification
	if got := ClassifyText("https://github.com/inkandcoin/ihub"); got != "url" {
		t.Fatalf("expected url, got %q", got)
	}
	if got := ClassifyText("#3B82F6"); got != "color" {
		t.Fatalf("expected color, got %q", got)
	}
	if got := ClassifyText(`{"hello":"ihub"}`); got != "code" {
		t.Fatalf("expected code for JSON, got %q", got)
	}

	// Record & dedup
	it1, err := store.Record(NewClip{Content: "https://example.com", SourceApp: "Safari"})
	if err != nil {
		t.Fatal(err)
	}
	if it1.Kind != "url" || it1.CopyCount != 1 {
		t.Fatalf("unexpected clip: %+v", it1)
	}
	it1Again, err := store.Record(NewClip{Content: "https://example.com", SourceApp: "Chrome"})
	if err != nil {
		t.Fatal(err)
	}
	if it1Again.ID != it1.ID || it1Again.CopyCount != 2 || it1Again.SourceApp != "Chrome" {
		t.Fatalf("dedup failed: %+v", it1Again)
	}

	// Fake minimal PNG header (32x16)
	var pngBuf bytes.Buffer
	pngBuf.WriteString("\x89PNG\r\n\x1a\n")
	pngBuf.Write([]byte{0, 0, 0, 13, 'I', 'H', 'D', 'R'})
	_ = binary.Write(&pngBuf, binary.BigEndian, uint32(32))
	_ = binary.Write(&pngBuf, binary.BigEndian, uint32(16))
	pngBuf.Write([]byte{8, 6, 0, 0, 0})

	imgItem, err := store.Record(NewClip{PNGBytes: pngBuf.Bytes(), SourceApp: "Screenshot"})
	if err != nil {
		t.Fatal(err)
	}
	if imgItem.Kind != "image" || imgItem.ImageW != 32 || imgItem.ImageH != 16 || imgItem.ImageFile == "" {
		t.Fatalf("unexpected image clip: %+v", imgItem)
	}
	if raw, err := store.ReadMedia(imgItem.ImageFile); err != nil || len(raw) != pngBuf.Len() {
		t.Fatalf("ReadMedia failed: %v", err)
	}

	// Pin survives ClearUnpinned
	pinned, ok, err := store.TogglePin(it1.ID)
	if err != nil || !ok || !pinned.Pinned {
		t.Fatalf("TogglePin failed: %+v %v %v", pinned, ok, err)
	}
	removed, err := store.ClearUnpinned()
	if err != nil || removed != 1 {
		t.Fatalf("ClearUnpinned: removed=%d err=%v", removed, err)
	}
	if _, err := store.ReadMedia(imgItem.ImageFile); err == nil {
		t.Fatal("expected dropped image media file to be removed")
	}

	// Reload from disk verifies persistence
	reloaded := NewStore(paths)
	total, pinnedCount := reloaded.Count()
	if total != 1 || pinnedCount != 1 {
		t.Fatalf("expected 1 pinned item after reload, got total=%d pinned=%d", total, pinnedCount)
	}
}
