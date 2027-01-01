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
	htmlTagRe       = regexp.MustCompile(`(?i)<html\b[^>]*>`)
	langAttrRe      = regexp.MustCompile(`(?i)\slang\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)`)
	dataThemeAttrRe = regexp.MustCompile(`(?i)\sdata-theme\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)`)
)

const launcherSkeletonHTML = `<div id="root"><div style="height:100vh;box-sizing:border-box;display:flex;flex-direction:column;border-radius:12px;overflow:hidden;border:1px solid var(--sk-line);background:var(--sk-bg);font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif"><div style="display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid var(--sk-border)"><span style="width:16px;height:16px;border-radius:50%;border:2px solid var(--sk-muted);opacity:.75;box-sizing:border-box;flex:none"></span><span style="font-size:15px;line-height:22px;color:var(--sk-ph);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">__PLACEHOLDER__</span></div><div style="flex:1;padding:10px 12px;display:flex;flex-direction:column;gap:6px"><div style="height:40px;border-radius:8px;background:var(--sk-row-hi)"></div><div style="height:40px;border-radius:8px;background:var(--sk-row)"></div><div style="height:40px;border-radius:8px;background:var(--sk-row)"></div><div style="height:40px;border-radius:8px;background:var(--sk-row)"></div></div><div style="height:32px;border-top:1px solid var(--sk-border)"></div></div></div>`

// injectLauncherSkeleton paints an immediate zero-JS launcher shell on ?view=launcher
// before React hydrates, matching the active theme with zero light/dark flash.
func injectLauncherSkeleton(data []byte, theme, placeholder string) []byte {
	bg, line, border, bar, rowHi, row, muted := "#1a1b1e", "#3d424d", "#2d3139", "rgba(255,255,255,.1)", "rgba(255,255,255,.07)", "rgba(255,255,255,.035)", "#8e929b"
	ph := "#9aa0aa"
	if theme == "light" {
		bg, line, border, bar, rowHi, row, muted = "#f6f3ec", "#cbc4b5", "#dfd9cc", "rgba(26,27,30,.1)", "rgba(26,27,30,.06)", "rgba(26,27,30,.03)", "#575a62"
		ph = "#7b7e86"
	}
	skeleton := strings.ReplaceAll(launcherSkeletonHTML, "__PLACEHOLDER__", placeholder)
	s := string(data)
	if loc := htmlTagRe.FindStringIndex(s); loc != nil {
		tag := s[loc[0]:loc[1]]
		if dataThemeAttrRe.MatchString(tag) {
			tag = dataThemeAttrRe.ReplaceAllString(tag, ` data-theme="`+theme+`"`)
		} else {
			tag = strings.TrimSuffix(tag, ">") + ` data-theme="` + theme + `">`
		}
		s = s[:loc[0]] + tag + s[loc[1]:]
	}
	styleTag := `<style>:root{--sk-bg:` + bg + `;--sk-line:` + line + `;--sk-border:` + border + `;--sk-bar:` + bar + `;--sk-row-hi:` + rowHi + `;--sk-row:` + row + `;--sk-muted:` + muted + `;--sk-ph:` + ph + `}html,body{margin:0;background:transparent}</style></head>`
	s = strings.Replace(s, "</head>", styleTag, 1)
	s = strings.Replace(s, `<div id="root"></div>`, skeleton, 1)
	return []byte(s)
}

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
	cfg, _, _ := config.LoadFrom(paths.ConfigFile)
	lang := normalizeHTMLLang(i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale))
	if r.URL.Query().Get("view") == "launcher" {
		theme := strings.ToLower(strings.TrimSpace(cfg.Wall.Theme))
		if theme != "light" {
			theme = "dark"
		}
		placeholder := "Search apps, tools, capsules, or type a command…"
		if lang == "zh-CN" {
			placeholder = "搜索应用、工具、胶囊，或输入指令…"
		}
		data = injectLauncherSkeleton(data, theme, placeholder)
	}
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
