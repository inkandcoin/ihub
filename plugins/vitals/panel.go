package vitals

import _ "embed"

// PanelIndexHTML is the self-contained Vitals dashboard served as the plugin's panel.
//
//go:embed panel/index.html
var PanelIndexHTML []byte
