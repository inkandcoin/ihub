// Package web embeds the built React + Tailwind + react-grid-layout frontend
// into both the desktop app and the headless Server Build binary.
package web

import "embed"

// FS holds the compiled web/dist assets.
//
//go:embed all:dist
var FS embed.FS
