package rss

import _ "embed"

// PanelIndexHTML is the self-contained RSS feed manager served as the plugin's panel.
//
//go:embed panel/index.html
var PanelIndexHTML []byte
