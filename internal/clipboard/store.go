// Package clipboard implements ihub's built-in lightweight clipboard history:
//   - Zero external dependencies (atomic JSON index in state/clipboard.json + PNG media in data/clipboard/media/)
//   - Smart classification (text, url, color, code, image), SHA-256 deduplication, and pinning
//   - Zero-cgo macOS NSPasteboard O(1) changeCount watcher with password-manager privacy filtering
package clipboard

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

const (
	DefaultMaxItems = 500
	MaxImageBytes   = 6 * 1024 * 1024
)

var (
	colorHexRe = regexp.MustCompile(`^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$`)
	colorFnRe  = regexp.MustCompile(`^(rgb|rgba|hsl|hsla)\([^)]+\)$`)
)

// Item is one recorded clipboard entry.
type Item struct {
	ID        int64  `json:"id"`
	Hash      string `json:"hash"`
	Kind      string `json:"kind"` // text | url | color | code | image
	Content   string `json:"content"`
	Preview   string `json:"preview"`
	ImageFile string `json:"image_file,omitempty"`
	ImageURL  string `json:"image_url,omitempty"`
	ImageW    int    `json:"image_w,omitempty"`
	ImageH    int    `json:"image_h,omitempty"`
	ByteSize  int    `json:"byte_size"`
	SourceApp string `json:"source_app,omitempty"`
	CopyCount int    `json:"copy_count"`
	Pinned    bool   `json:"pinned"`
	CreatedAt int64  `json:"created_at"`
	UpdatedAt int64  `json:"updated_at"`
}

// NewClip describes an incoming clipboard capture.
type NewClip struct {
	Kind      string
	Content   string
	PNGBytes  []byte
	SourceApp string
}

// Query filters clipboard history searches.
type Query struct {
	Text       string
	Kind       string
	PinnedOnly bool
	Limit      int
}

type indexFile struct {
	Version int    `json:"version"`
	NextID  int64  `json:"next_id"`
	Items   []Item `json:"items"`
}

// Store is a thread-safe persistent clipboard store backed by state/clipboard.json
// and data/clipboard/media/.
type Store struct {
	mu        sync.RWMutex
	indexPath string
	mediaDir  string
	maxItems  int
	nextID    int64
	items     []Item
}

// NewStore opens or initializes the clipboard store under paths.
func NewStore(paths config.Paths) *Store {
	s := &Store{
		indexPath: filepath.Join(paths.StateDir, "clipboard.json"),
		mediaDir:  filepath.Join(paths.PluginDataDir("clipboard"), "media"),
		maxItems:  DefaultMaxItems,
		nextID:    1,
		items:     []Item{},
	}
	s.load()
	return s
}

func (s *Store) load() {
	raw, err := os.ReadFile(s.indexPath)
	if err != nil {
		return
	}
	var doc indexFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return
	}
	if doc.NextID > 0 {
		s.nextID = doc.NextID
	}
	if doc.Items != nil {
		s.items = doc.Items
		for _, it := range s.items {
			if it.ID >= s.nextID {
				s.nextID = it.ID + 1
			}
		}
	}
}

func (s *Store) persistLocked() error {
	doc := indexFile{
		Version: 1,
		NextID:  s.nextID,
		Items:   s.items,
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return config.WriteFileAtomic(s.indexPath, raw, 0o644)
}

// ClassifyText categorizes plain text into url, color, code, or text.
func ClassifyText(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "text"
	}
	if !strings.ContainsAny(trimmed, " \t\r\n") &&
		(strings.HasPrefix(trimmed, "http://") || strings.HasPrefix(trimmed, "https://")) {
		return "url"
	}
	if colorHexRe.MatchString(trimmed) || colorFnRe.MatchString(strings.ToLower(trimmed)) {
		return "color"
	}
	if (strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}")) ||
		(strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")) {
		if json.Valid([]byte(trimmed)) {
			return "code"
		}
	}
	lines := strings.Count(trimmed, "\n")
	if lines >= 2 {
		for _, kw := range []string{"func ", "function ", "const ", "import ", "package ", "def ", "class ", "SELECT ", "export ", "=>", "```"} {
			if strings.Contains(trimmed, kw) {
				return "code"
			}
		}
	}
	return "text"
}

// Record stores or deduplicates a new clip entry atomically.
func (s *Store) Record(clip NewClip) (Item, error) {
	now := time.Now().Unix()

	isImage := len(clip.PNGBytes) > 0
	if !isImage && strings.TrimSpace(clip.Content) == "" {
		return Item{}, errors.New("empty clipboard content")
	}
	if isImage && len(clip.PNGBytes) > MaxImageBytes {
		return Item{}, fmt.Errorf("image exceeds max size (%d bytes)", MaxImageBytes)
	}

	var hashHex, kind, content, preview, imgFile string
	var imgW, imgH, byteSize int

	if isImage {
		sum := sha256.Sum256(clip.PNGBytes)
		hashHex = "img:" + hex.EncodeToString(sum[:16])
		kind = "image"
		byteSize = len(clip.PNGBytes)
		imgW, imgH = pngDimensions(clip.PNGBytes)
		imgFile = hex.EncodeToString(sum[:16]) + ".png"
		if clip.Content != "" {
			content = clip.Content
		} else if imgW > 0 && imgH > 0 {
			content = fmt.Sprintf("PNG %d×%d · %.1f KB", imgW, imgH, float64(byteSize)/1024.0)
		} else {
			content = fmt.Sprintf("PNG · %.1f KB", float64(byteSize)/1024.0)
		}
		preview = content
		if err := os.MkdirAll(s.mediaDir, 0o755); err != nil {
			return Item{}, err
		}
		target := filepath.Join(s.mediaDir, imgFile)
		if _, err := os.Stat(target); os.IsNotExist(err) {
			if err := config.WriteFileAtomic(target, clip.PNGBytes, 0o644); err != nil {
				return Item{}, err
			}
		}
	} else {
		sum := sha256.Sum256([]byte(clip.Content))
		hashHex = "txt:" + hex.EncodeToString(sum[:16])
		kind = clip.Kind
		if kind == "" {
			kind = ClassifyText(clip.Content)
		}
		content = clip.Content
		preview = makePreview(content, 180)
		byteSize = len(content)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.items {
		if s.items[i].Hash == hashHex {
			s.items[i].CopyCount++
			s.items[i].UpdatedAt = now
			if clip.SourceApp != "" {
				s.items[i].SourceApp = clip.SourceApp
			}
			it := s.items[i]
			s.sortLocked()
			if err := s.persistLocked(); err != nil {
				return Item{}, err
			}
			return it, nil
		}
	}

	item := Item{
		ID:        s.nextID,
		Hash:      hashHex,
		Kind:      kind,
		Content:   content,
		Preview:   preview,
		ImageFile: imgFile,
		ImageW:    imgW,
		ImageH:    imgH,
		ByteSize:  byteSize,
		SourceApp: clip.SourceApp,
		CopyCount: 1,
		Pinned:    false,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if imgFile != "" {
		item.ImageURL = "/api/clipboard/media/" + imgFile
	}
	s.nextID++
	s.items = append([]Item{item}, s.items...)
	s.sortLocked()
	s.pruneLocked()
	if err := s.persistLocked(); err != nil {
		return Item{}, err
	}
	return item, nil
}

// List queries clipboard history ordered by pinned first, then most recently updated.
func (s *Store) List(q Query) []Item {
	s.mu.RLock()
	defer s.mu.RUnlock()

	limit := q.Limit
	if limit <= 0 || limit > 500 {
		limit = 80
	}
	needle := strings.ToLower(strings.TrimSpace(q.Text))
	kindFilter := strings.ToLower(strings.TrimSpace(q.Kind))

	out := make([]Item, 0, min(limit, len(s.items)))
	for _, it := range s.items {
		if q.PinnedOnly && !it.Pinned {
			continue
		}
		if kindFilter != "" && kindFilter != "all" && it.Kind != kindFilter {
			continue
		}
		if needle != "" {
			hay := strings.ToLower(it.Content + " " + it.SourceApp + " " + it.Kind)
			if !strings.Contains(hay, needle) {
				continue
			}
		}
		out = append(out, it)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// Get returns a single item by ID.
func (s *Store) Get(id int64) (Item, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, it := range s.items {
		if it.ID == id {
			return it, true
		}
	}
	return Item{}, false
}

// Count returns total and pinned counts.
func (s *Store) Count() (total int, pinned int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	total = len(s.items)
	for _, it := range s.items {
		if it.Pinned {
			pinned++
		}
	}
	return total, pinned
}

// TogglePin flips an item's pinned status.
func (s *Store) TogglePin(id int64) (Item, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.items {
		if s.items[i].ID == id {
			s.items[i].Pinned = !s.items[i].Pinned
			it := s.items[i]
			s.sortLocked()
			return it, true, s.persistLocked()
		}
	}
	return Item{}, false, nil
}

// Delete removes one item and its associated PNG media file if unused.
func (s *Store) Delete(id int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.items {
		if s.items[i].ID == id {
			imgFile := s.items[i].ImageFile
			s.items = append(s.items[:i], s.items[i+1:]...)
			if imgFile != "" && !s.imageReferencedLocked(imgFile) {
				_ = os.Remove(filepath.Join(s.mediaDir, imgFile))
			}
			return true, s.persistLocked()
		}
	}
	return false, nil
}

// ClearUnpinned removes all non-pinned items and cleans up orphaned PNG files.
func (s *Store) ClearUnpinned() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make([]Item, 0, len(s.items))
	removedImages := make([]string, 0)
	removedCount := 0
	for _, it := range s.items {
		if it.Pinned {
			kept = append(kept, it)
		} else {
			removedCount++
			if it.ImageFile != "" {
				removedImages = append(removedImages, it.ImageFile)
			}
		}
	}
	s.items = kept
	for _, f := range removedImages {
		if !s.imageReferencedLocked(f) {
			_ = os.Remove(filepath.Join(s.mediaDir, f))
		}
	}
	return removedCount, s.persistLocked()
}

// ReadMedia resolves and reads a captured PNG image safely.
func (s *Store) ReadMedia(filename string) ([]byte, error) {
	cleaned := filepath.Base(strings.TrimSpace(filename))
	if cleaned == "" || cleaned != filename || strings.HasPrefix(cleaned, ".") || !strings.HasSuffix(cleaned, ".png") {
		return nil, errors.New("invalid media filename")
	}
	return os.ReadFile(filepath.Join(s.mediaDir, cleaned))
}

func (s *Store) imageReferencedLocked(file string) bool {
	for _, it := range s.items {
		if it.ImageFile == file {
			return true
		}
	}
	return false
}

func (s *Store) sortLocked() {
	sort.SliceStable(s.items, func(i, j int) bool {
		if s.items[i].Pinned != s.items[j].Pinned {
			return s.items[i].Pinned
		}
		if s.items[i].UpdatedAt != s.items[j].UpdatedAt {
			return s.items[i].UpdatedAt > s.items[j].UpdatedAt
		}
		return s.items[i].ID > s.items[j].ID
	})
}

func (s *Store) pruneLocked() {
	unpinned := 0
	kept := make([]Item, 0, len(s.items))
	var dropped []string
	for _, it := range s.items {
		if it.Pinned {
			kept = append(kept, it)
			continue
		}
		unpinned++
		if unpinned <= s.maxItems {
			kept = append(kept, it)
		} else if it.ImageFile != "" {
			dropped = append(dropped, it.ImageFile)
		}
	}
	s.items = kept
	for _, f := range dropped {
		if !s.imageReferencedLocked(f) {
			_ = os.Remove(filepath.Join(s.mediaDir, f))
		}
	}
}

func makePreview(raw string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(raw), " ")
	runes := []rune(collapsed)
	if len(runes) <= maxRunes {
		return collapsed
	}
	return string(runes[:maxRunes]) + "…"
}

func pngDimensions(b []byte) (int, int) {
	if len(b) < 24 || string(b[:8]) != "\x89PNG\r\n\x1a\n" {
		return 0, 0
	}
	w := int(binary.BigEndian.Uint32(b[16:20]))
	h := int(binary.BigEndian.Uint32(b[20:24]))
	return w, h
}
