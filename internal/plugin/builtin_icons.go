package plugin

import (
	"embed"
	"path"
)

//go:embed builtin_icons/*.svg
var builtinIconsFS embed.FS

// builtinAppIcon returns the embedded B1 SVG app icon for an official built-in plugin.
func builtinAppIcon(id string) ([]byte, bool) {
	if err := ValidateID(id); err != nil {
		return nil, false
	}
	data, err := builtinIconsFS.ReadFile(path.Join("builtin_icons", id+".svg"))
	if err != nil || len(data) == 0 {
		return nil, false
	}
	return data, true
}
