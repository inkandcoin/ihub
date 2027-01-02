package plugin

import _ "embed"

//go:embed panels/links.html
var linksPanelHTML []byte

//go:embed panels/services.html
var servicesPanelHTML []byte
