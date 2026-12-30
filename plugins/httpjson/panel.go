package httpjson

import _ "embed"

// PanelIndexHTML is the self-contained card builder served as the plugin's panel.
//
//go:embed panel/index.html
var PanelIndexHTML []byte
