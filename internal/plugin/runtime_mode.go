package plugin

import (
	"errors"

	"github.com/inkandcoin/ihub/internal/config"
	"gopkg.in/yaml.v3"
)

// RuntimeInfo reports a plugin's effective runtime mode and whether it has an
// in-process Go handler (`canInProcess == true` means movable between modes).
func (m *Manager) RuntimeInfo(id string) (mode string, canInProcess bool, ok bool) {
	d, found := m.find(id)
	if !found {
		return "", false, false
	}
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	return m.effectiveRuntime(d.manifest, cfg.Plugins.Runtime), hasBuiltin(m.builtins, id), true
}

// SetRuntimeMode persists a plugin's runtime mode ("inprocess" or "process") into
// ihub.yaml (preserving comments) and stops any running subprocess of that plugin
// so the new mode takes effect on the very next request without restarting ihub.
func (m *Manager) SetRuntimeMode(id, mode string) error {
	if mode != "inprocess" && mode != "process" {
		return errors.New("runtime mode must be inprocess or process")
	}
	d, ok := m.find(id)
	if !ok {
		return ErrNotFound
	}
	if d.manifest.InProcessOnly && mode != "inprocess" {
		cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
		if cfg.Locale == "zh-CN" {
			return errors.New(d.manifest.Name.Resolve("zh-CN", id) + "需要常驻在进程内运行，只支持 inprocess 模式")
		}
		return errors.New(d.manifest.Name.Resolve("en", id) + " must run in-process and only supports inprocess mode")
	}
	if mode == "inprocess" && !hasBuiltin(m.builtins, d.manifest.ID) {
		cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
		if cfg.Locale == "zh-CN" {
			return errors.New("只有带内置 Go 处理器的插件才能挪入进程内运行（inprocess）")
		}
		return errors.New("only plugins with a compiled Go handler can run in-process (inprocess)")
	}

	if _, err := config.PatchYAML(m.paths.ConfigFile, func(doc *yaml.Node) error {
		node := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: mode}
		return config.SetYAMLPath(doc, []string{"plugins", "runtime", id}, node)
	}); err != nil {
		return err
	}

	// Drop cached local handle and stop any running child process immediately.
	m.mu.Lock()
	delete(m.local, id)
	m.mu.Unlock()
	m.Stop(id)
	return nil
}
