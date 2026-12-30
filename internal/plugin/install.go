package plugin

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/inkandcoin/ihub/internal/config"
	"gopkg.in/yaml.v3"
)

// Link creates a symlink inside ~/.ihub/plugins/<id> pointing at localDir.
// Intended for CLI (`ihub plugin link`) and local plugin development.
func (m *Manager) Link(localDir string, force bool) (Manifest, string, error) {
	absSrc, err := filepath.Abs(config.ExpandHome(strings.TrimSpace(localDir)))
	if err != nil {
		return Manifest{}, "", fmt.Errorf("resolve path: %w", err)
	}
	mf, err := LoadManifest(absSrc)
	if err != nil {
		return Manifest{}, "", err
	}
	if err := m.paths.EnsureLayout(); err != nil {
		return Manifest{}, "", err
	}
	dest := filepath.Join(m.paths.PluginsDir, mf.ID)
	if filepath.Clean(absSrc) == filepath.Clean(dest) {
		return Manifest{}, "", fmt.Errorf("plugin directory is already at %s; nothing to link", dest)
	}
	if _, err := os.Lstat(dest); err == nil {
		if !force {
			return Manifest{}, "", fmt.Errorf("plugin %q already exists (use --force to replace)", mf.ID)
		}
		m.Stop(mf.ID)
		if err := os.RemoveAll(dest); err != nil {
			return Manifest{}, "", err
		}
	}
	if err := os.Symlink(absSrc, dest); err != nil {
		return Manifest{}, "", fmt.Errorf("symlink %s -> %s: %w", dest, absSrc, err)
	}
	return mf, dest, nil
}

// Install copies a plugin from a local directory, GitHub owner/repo shorthand,
// or Git URL into ~/.ihub/plugins/<id>. CLI-only; never exposed over Web HTTP.
func (m *Manager) Install(source, subdir string, force bool) (Manifest, string, error) {
	mf, rep, err := m.InstallWithOptions(InstallOptions{Source: source, Subdir: subdir, Force: force, Mode: "auto"})
	if rep.Source == "" {
		rep.Source = source
	}
	return mf, rep.Source, err
}

func (m *Manager) copyInstallDir(srcDir string, force bool) (Manifest, error) {
	mf, err := LoadManifest(srcDir)
	if err != nil {
		return Manifest{}, err
	}
	if err := m.paths.EnsureLayout(); err != nil {
		return Manifest{}, err
	}
	dest := filepath.Join(m.paths.PluginsDir, mf.ID)
	if _, err := os.Lstat(dest); err == nil && !force {
		return Manifest{}, fmt.Errorf("plugin %q already exists (use --force to overwrite)", mf.ID)
	}

	stage, err := os.MkdirTemp(m.paths.PluginsDir, ".install-stage-*")
	if err != nil {
		return Manifest{}, err
	}
	defer os.RemoveAll(stage)
	if err := copyDirFiltered(srcDir, stage); err != nil {
		return Manifest{}, err
	}

	m.Stop(mf.ID)
	backup := ""
	if _, err := os.Lstat(dest); err == nil {
		backup, err = os.MkdirTemp(m.paths.PluginsDir, ".install-backup-*")
		if err != nil {
			return Manifest{}, err
		}
		_ = os.Remove(backup)
		if err := os.Rename(dest, backup); err != nil {
			return Manifest{}, err
		}
	}
	if err := os.Rename(stage, dest); err != nil {
		if backup != "" {
			_ = os.Rename(backup, dest)
		}
		return Manifest{}, err
	}
	if backup != "" {
		_ = os.RemoveAll(backup)
	}
	return mf, nil
}

// Remove stops and deletes an installed or linked plugin directory.
func (m *Manager) Remove(id string) (bool, error) {
	if err := ValidateID(id); err != nil {
		return false, err
	}
	dest := filepath.Join(m.paths.PluginsDir, id)
	if _, err := os.Lstat(dest); err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	m.Stop(id)
	if err := os.RemoveAll(dest); err != nil {
		return false, err
	}
	_ = m.SetEnabled(id, true) // Clean from disabled list if present.
	return true, nil
}

// SetEnabled toggles plugin disabled state in ihub.yaml while preserving YAML comments.
func (m *Manager) SetEnabled(id string, enabled bool) error {
	if err := ValidateID(id); err != nil {
		return err
	}
	if !enabled {
		m.Stop(id)
	}
	cfg, _, err := config.LoadFrom(m.paths.ConfigFile)
	if err != nil {
		return err
	}
	set := disabledSet(cfg.Plugins.Disabled)
	if enabled {
		delete(set, id)
	} else {
		set[id] = true
	}
	list := make([]string, 0, len(set))
	for k := range set {
		list = append(list, k)
	}
	sort.Strings(list)

	var seq yaml.Node
	if err := seq.Encode(list); err != nil {
		return err
	}
	_, err = config.PatchYAML(m.paths.ConfigFile, func(doc *yaml.Node) error {
		return config.SetYAMLPath(doc, []string{"plugins", "disabled"}, &seq)
	})
	return err
}

func parseGitSource(raw string) (string, bool) {
	for _, prefix := range []string{"https://", "http://", "ssh://", "file://", "git@"} {
		if strings.HasPrefix(raw, prefix) {
			return raw, true
		}
	}
	parts := strings.Split(raw, "/")
	if len(parts) == 2 && parts[0] != "" && parts[1] != "" && !strings.HasPrefix(parts[0], ".") {
		return fmt.Sprintf("https://github.com/%s/%s.git", parts[0], parts[1]), true
	}
	return "", false
}

func copyDirFiltered(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if p != src && (name == ".git" || name == ".DS_Store" || name == "node_modules" || name == "__pycache__") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode())
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, in)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}
