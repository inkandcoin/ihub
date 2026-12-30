package server

import (
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"strings"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
)

var (
	htmlTagRe  = regexp.MustCompile(`(?i)<html\b[^>]*>`)
	langAttrRe = regexp.MustCompile(`(?i)\slang\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)`)
)

func normalizeHTMLLang(locale string) string {
	switch i18n.NormalizeLocale(locale) {
	case i18n.LocaleZhCN:
		return "zh-CN"
	default:
		return "en"
	}
}

// localizeHTMLLang rewrites the <html lang="..."> attribute to match the active UI
// language so browsers do not mistake a Chinese page for an English document and
// prompt for translation.
func localizeHTMLLang(data []byte, lang string) []byte {
	s := string(data)
	loc := htmlTagRe.FindStringIndex(s)
	if loc == nil {
		return data
	}
	tag := s[loc[0]:loc[1]]
	var newTag string
	if langAttrRe.MatchString(tag) {
		newTag = langAttrRe.ReplaceAllString(tag, ` lang="`+lang+`"`)
	} else {
		newTag = strings.TrimSuffix(tag, ">") + ` lang="` + lang + `">`
	}
	return []byte(s[:loc[0]] + newTag + s[loc[1]:])
}

func resolveDocumentLocale(r *http.Request, paths config.Paths) string {
	cfg, _, _ := config.LoadFrom(paths.ConfigFile)
	loc := i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
	return normalizeHTMLLang(loc)
}

func serveLocalizedHTMLBytes(w http.ResponseWriter, r *http.Request, data []byte, lang string) {
	out := localizeHTMLLang(data, lang)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Language", lang)
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(out)
	}
}

func serveMainIndexHTML(w http.ResponseWriter, r *http.Request, webFS fs.FS, paths config.Paths) {
	data, err := fs.ReadFile(webFS, "index.html")
	if err != nil {
		http.Error(w, "web index not found", http.StatusInternalServerError)
		return
	}
	lang := resolveDocumentLocale(r, paths)
	serveLocalizedHTMLBytes(w, r, data, lang)
}

func servePluginPanelFile(w http.ResponseWriter, r *http.Request, filePath, lang string) {
	if strings.HasSuffix(strings.ToLower(filePath), ".html") {
		data, err := os.ReadFile(filePath)
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		serveLocalizedHTMLBytes(w, r, data, lang)
		return
	}
	w.Header().Set("Content-Language", lang)
	http.ServeFile(w, r, filePath)
}
