package capsule

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// MaxCapsuleBytes is the largest single file accepted by import and sandbox PUT (32 MiB).
const MaxCapsuleBytes = 32 * 1024 * 1024

func isEntryExt(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	return ext == ".html" || ext == ".htm"
}

func backupFlatName(rel string) string {
	return strings.ReplaceAll(strings.TrimLeft(filepath.ToSlash(rel), "/"), "/", "__") + ".bak"
}

// BackupPath returns the simplified single recovery .bak path for rel (inside .bak/).
func (s *Store) BackupPath(rel string) (string, error) {
	if _, err := s.ResolveSafe(rel); err != nil {
		return "", err
	}
	return filepath.Join(s.root, ".bak", backupFlatName(rel)), nil
}

// HasBackup reports whether a recovery .bak copy exists and its size/mtime.
func (s *Store) HasBackup(rel string) (bool, int64, time.Time) {
	p, err := s.BackupPath(rel)
	if err != nil {
		return false, 0, time.Time{}
	}
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return false, 0, time.Time{}
	}
	return true, st.Size(), st.ModTime()
}

// RestoreBackup restores the latest .bak over rel. The current bytes are backed up
// into the same .bak first (via Save), so a restore can itself be undone by restoring again.
func (s *Store) RestoreBackup(rel string) (string, error) {
	if !isEntryExt(rel) {
		return "", ErrInvalidPath
	}
	p, err := s.BackupPath(rel)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", ErrNotFound
		}
		return "", err
	}
	etag, err := s.Save(rel, data, "")
	return etag, err
}

// Remove deletes a user .html/.htm capsule file. For a directory capsule (entry inside
// a subfolder), removeData optionally removes its sibling data/ folder, and the parent
// folder is removed only if it has become empty. Loose top-level .html files never touch
// a sibling root-level data directory. Returns keptData=true when a data/ dir remains.
func (s *Store) Remove(rel string, removeData bool) (keptData bool, err error) {
	if !isEntryExt(rel) {
		return true, ErrInvalidPath
	}
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return true, err
	}
	cleanRoot := filepath.Clean(s.root)
	if filepath.Clean(target) == cleanRoot {
		return true, ErrInvalidPath
	}
	st, err := os.Stat(target)
	if err != nil || st.IsDir() {
		return true, ErrNotFound
	}
	if err := os.Remove(target); err != nil {
		return true, err
	}

	// Drop the single .bak recovery copy belonging to this entry.
	if bak, berr := s.BackupPath(rel); berr == nil {
		_ = os.Remove(bak)
	}

	parent := filepath.Dir(target)
	dataDir := filepath.Join(parent, "data")
	keptData = true
	if _, serr := os.Stat(dataDir); errors.Is(serr, os.ErrNotExist) {
		keptData = false
	}
	if removeData && parent != cleanRoot {
		_ = os.RemoveAll(dataDir)
		keptData = false
	}
	if parent != cleanRoot {
		// Removes only if nothing else (or only kept data/) is left? os.Remove fails if non-empty,
		// which is exactly what we want when removeData=false keeps data/.
		_ = os.Remove(parent)
	}
	return keptData, nil
}
