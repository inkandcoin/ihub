// Package capsule serves single-file and directory HTML capsules from ~/.ihub/capsules/
// with strict CSP, If-Match ETag optimistic locking (412), atomic writes, and a
// single .bak recovery copy.
package capsule

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/inkandcoin/ihub/internal/config"
)

var (
	// ErrInvalidPath indicates a traversal attempt or hidden segment.
	ErrInvalidPath = errors.New("invalid capsule path")
	// ErrConflict indicates an If-Match ETag mismatch (HTTP 412).
	ErrConflict = errors.New("capsule etag conflict")
	// ErrNotFound indicates the requested capsule file does not exist.
	ErrNotFound = errors.New("capsule not found")
)

// Entry describes a discovered capsule.
type Entry struct {
	Name      string      `json:"name"`
	Path      string      `json:"path"`
	URL       string      `json:"url"`
	SizeBytes int64       `json:"size_bytes"`
	HasData   bool        `json:"has_data"`
	Storage   StorageMode `json:"storage"`
}

// Store hosts capsules rooted at a directory.
type Store struct {
	root string
}

// NewStore creates a capsule store rooted at dir.
func NewStore(dir string) *Store {
	return &Store{root: dir}
}

// Root returns the active capsule directory.
func (s *Store) Root() string {
	return s.root
}

// BuildCSP constructs the strict Content-Security-Policy for capsule pages.
func BuildCSP(connectHosts []string) string {
	connect := []string{"'self'"}
	for _, host := range connectHosts {
		h := strings.TrimSpace(host)
		if h == "" || strings.ContainsAny(h, " ;'\"\r\n") {
			continue
		}
		connect = append(connect, "http://"+h, "https://"+h, "ws://"+h, "wss://"+h)
	}
	return fmt.Sprintf(
		"default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src %s; frame-ancestors 'none'; base-uri 'self'",
		strings.Join(connect, " "),
	)
}

// List scans the capsule root recursively, ignoring hidden directories (.bak, .git)
// and capsule ./data/ directories.
func (s *Store) List() []Entry {
	if _, err := os.Stat(s.root); err != nil {
		return []Entry{}
	}
	var out []Entry
	_ = filepath.WalkDir(s.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p == s.root {
			return nil
		}
		name := d.Name()
		if strings.HasPrefix(name, ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			// Do not list files inside a capsule's ./data/ directory as top-level capsules.
			if name == "data" {
				return filepath.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(filepath.Ext(name))
		if ext != ".html" && ext != ".htm" {
			return nil
		}
		rel, err := filepath.Rel(s.root, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		info, _ := d.Info()
		var size int64
		if info != nil {
			size = info.Size()
		}
		display := strings.TrimSuffix(name, filepath.Ext(name))
		if strings.EqualFold(name, "index.html") {
			parent := filepath.Base(filepath.Dir(p))
			if parent != "." && parent != filepath.Base(s.root) {
				display = parent
			}
		}
		dataDir := filepath.Join(filepath.Dir(p), "data")
		hasData := false
		if st, err := os.Stat(dataDir); err == nil && st.IsDir() {
			hasData = true
		}
		out = append(out, Entry{
			Name:      display,
			Path:      relSlash,
			URL:       "/capsules/" + relSlash,
			SizeBytes: size,
			HasData:   hasData,
			Storage:   s.StorageModeOf(relSlash),
		})
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// ResolveSafe validates a URL-relative path under the capsule root.
func (s *Store) ResolveSafe(rel string) (string, error) {
	cleaned := strings.TrimLeft(strings.TrimSpace(rel), "/")
	if cleaned == "" {
		return "", ErrInvalidPath
	}
	parts := strings.Split(filepath.ToSlash(cleaned), "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
			return "", ErrInvalidPath
		}
	}
	full := filepath.Join(append([]string{s.root}, parts...)...)
	absRoot, err := filepath.Abs(s.root)
	if err != nil {
		return "", ErrInvalidPath
	}
	absFull, err := filepath.Abs(full)
	if err != nil {
		return "", ErrInvalidPath
	}
	if absFull != absRoot && !strings.HasPrefix(absFull, absRoot+string(os.PathSeparator)) {
		return "", ErrInvalidPath
	}
	if st, err := os.Stat(absFull); err == nil && st.IsDir() {
		idx := filepath.Join(absFull, "index.html")
		if _, err := os.Stat(idx); err == nil {
			return idx, nil
		}
	}
	return absFull, nil
}

// Read reads a capsule or its ./data/ file along with its ETag.
func (s *Store) Read(rel string) ([]byte, string, string, error) {
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return nil, "", "", err
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", "", ErrNotFound
		}
		return nil, "", "", err
	}
	return raw, config.ETag(raw), target, nil
}

// Save atomically writes a capsule or ./data/ file with If-Match ETag checking
// and keeps one latest recovery copy under .bak/.
func (s *Store) Save(rel string, body []byte, ifMatch string) (string, error) {
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return "", err
	}

	existing, err := os.ReadFile(target)
	exists := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	trimmedMatch := strings.TrimSpace(ifMatch)
	if trimmedMatch != "" && trimmedMatch != "*" {
		if !exists {
			return "", ErrConflict
		}
		if config.ETag(existing) != trimmedMatch {
			return "", ErrConflict
		}
	}

	// Keep a single latest .bak recovery copy before overwriting an existing file.
	if exists {
		bakDir := filepath.Join(s.root, ".bak")
		if err := os.MkdirAll(bakDir, 0o755); err == nil {
			flat := strings.ReplaceAll(strings.TrimLeft(filepath.ToSlash(rel), "/"), "/", "__")
			_ = config.WriteFileAtomic(filepath.Join(bakDir, flat+".bak"), existing, 0o644)
		}
	}

	if err := config.WriteFileAtomic(target, body, 0o644); err != nil {
		return "", err
	}
	return config.ETag(body), nil
}
