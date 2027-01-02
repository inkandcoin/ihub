package capsule

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// StorageMode classifies how a capsule persists its user data:
//   - StorageData ("data"): code in HTML, user state in sibling ./data/ files.
//     Safe to upgrade in place; PUT to .html is blocked so code stays immutable.
//   - StorageSelfContained ("self-contained"): user data is embedded inside the HTML
//     document itself (e.g. TiddlyWiki). PUT to .html is allowed, while direct
//     overwrite upgrade is locked to prevent data loss.
type StorageMode string

const (
	StorageData          StorageMode = "data"
	StorageSelfContained StorageMode = "self-contained"
)

var (
	// ErrSelfContainedLocked indicates an overwrite/upgrade was blocked because
	// the capsule stores user data inside its own HTML file.
	ErrSelfContainedLocked = errors.New("self-contained capsule cannot be overwritten directly")
	// ErrHTMLPutForbidden indicates a PUT tried to overwrite a standard (data-mode) HTML entry.
	ErrHTMLPutForbidden = errors.New("PUT to standard capsule HTML is forbidden; write under ./data/ instead")
)

var metaStorageTagRe = regexp.MustCompile(`(?is)<meta\b[^>]*name\s*=\s*["']ihub-capsule-storage["'][^>]*>`)
var metaContentAttrRe = regexp.MustCompile(`(?is)\bcontent\s*=\s*["']([^"']+)["']`)

// DetectStorageMode inspects HTML bytes to classify a capsule's storage model.
// Priority:
//  1. Explicit <meta name="ihub-capsule-storage" content="self-contained|data">
//  2. Known self-contained document signatures (e.g. TiddlyWiki)
//  3. Default: StorageData
func DetectStorageMode(raw []byte) StorageMode {
	if len(raw) == 0 {
		return StorageData
	}
	// Scan prefix (head) for meta tags; cap at 128 KiB to keep listing fast even for multi-MB wikis.
	head := raw
	if len(head) > 128*1024 {
		head = head[:128*1024]
	}

	if tag := metaStorageTagRe.Find(head); len(tag) > 0 {
		if m := metaContentAttrRe.FindSubmatch(tag); len(m) >= 2 {
			val := strings.ToLower(strings.TrimSpace(string(m[1])))
			if val == string(StorageSelfContained) {
				return StorageSelfContained
			}
			if val == string(StorageData) {
				return StorageData
			}
		}
	}

	lowerHead := bytes.ToLower(head)
	if bytes.Contains(lowerHead, []byte(`name="application-name" content="tiddlywiki"`)) ||
		bytes.Contains(lowerHead, []byte(`content="tiddlywiki" name="application-name"`)) ||
		bytes.Contains(lowerHead, []byte(`name="generator" content="tiddlywiki"`)) ||
		bytes.Contains(lowerHead, []byte(`tiddlywiki-tiddler-store`)) {
		return StorageSelfContained
	}
	return StorageData
}

// IsDataPath reports whether rel targets a file inside a capsule's ./data/ directory.
func IsDataPath(rel string) bool {
	parts := strings.Split(filepath.ToSlash(strings.TrimLeft(strings.TrimSpace(rel), "/")), "/")
	for i := 0; i < len(parts)-1; i++ {
		if parts[i] == "data" {
			return true
		}
	}
	return false
}

// StorageModeOf inspects an existing capsule file on disk and returns its StorageMode.
func (s *Store) StorageModeOf(rel string) StorageMode {
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return StorageData
	}
	f, err := os.Open(target)
	if err != nil {
		return StorageData
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, 128*1024))
	if err != nil {
		return StorageData
	}
	return DetectStorageMode(buf)
}

// SaveClientPUT enforces the capsule storage policy for browser/WebDAV PUT requests:
//   - Files inside ./data/ are always writable (atomic + ETag If-Match + .bak).
//   - HTML files outside ./data/ are writable ONLY when classified as StorageSelfContained
//     (checked against the existing file if present, or the incoming payload if newly created).
func (s *Store) SaveClientPUT(rel string, body []byte, ifMatch string) (string, error) {
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return "", err
	}
	if !IsDataPath(rel) && isEntryExt(target) {
		var mode StorageMode
		if _, statErr := os.Stat(target); statErr == nil {
			mode = s.StorageModeOf(rel)
		} else {
			mode = DetectStorageMode(body)
		}
		if mode != StorageSelfContained {
			return "", ErrHTMLPutForbidden
		}
	}
	return s.Save(rel, body, ifMatch)
}

// Upgrade safely replaces the HTML program of an existing standard (data-mode) capsule.
// It refuses to overwrite self-contained capsules (ErrSelfContainedLocked), keeps one
// latest .bak recovery copy of the previous HTML, and never touches any sibling ./data/ dir.
func (s *Store) Upgrade(rel string, newHTML []byte) (string, error) {
	rel = filepath.ToSlash(strings.TrimLeft(strings.TrimSpace(rel), "/"))
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return "", err
	}
	if !isEntryExt(target) || IsDataPath(rel) {
		return "", ErrInvalidPath
	}
	if _, err := os.Stat(target); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	if s.StorageModeOf(rel) == StorageSelfContained {
		return "", ErrSelfContainedLocked
	}
	return s.Save(rel, newHTML, "")
}
