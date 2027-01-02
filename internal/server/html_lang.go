package server

import (
	"html"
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

func servePluginPanelFile(w http.ResponseWriter, r *http.Request, filePath, lang, theme string) {
	if strings.HasSuffix(strings.ToLower(filePath), ".html") {
		data, err := os.ReadFile(filePath)
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		data = setHTMLThemeAttr(data, theme)
		data = injectThemeBridge(data)
		serveLocalizedHTMLBytes(w, r, data, lang)
		return
	}
	w.Header().Set("Content-Language", lang)
	http.ServeFile(w, r, filePath)
}

func setHTMLThemeAttr(data []byte, theme string) []byte {
	if theme != "light" {
		theme = "dark"
	}
	s := string(data)
	loc := htmlTagRe.FindStringIndex(s)
	if loc == nil {
		return data
	}
	tag := s[loc[0]:loc[1]]
	if dataThemeAttrRe.MatchString(tag) {
		tag = dataThemeAttrRe.ReplaceAllString(tag, ` data-theme="`+theme+`"`)
	} else {
		tag = strings.TrimSuffix(tag, ">") + ` data-theme="` + theme + `">`
	}
	return []byte(s[:loc[0]] + tag + s[loc[1]:])
}

// pluginThemeBridgeJS applies host-pushed `--ink-*` CSS variables onto the plugin document root.
// Cross-origin iframes do not inherit host CSS variables, so the host sends computed values over
// `ihub:theme`. CSS custom properties cascade automatically — no plugin JS re-render needed, and
// external plugins' own `ihub:theme` handlers still receive the same message event.
const pluginThemeBridgeJS = `<script id="ihub-theme-bridge">(function(){var mode='',lastKey='',pending=false,hooked=false;function report(){if(pending)return;pending=true;requestAnimationFrame(function(){pending=false;if(window.parent===window||!document.body)return;var de=document.documentElement,b=document.body,csB=getComputedStyle(b),csD=getComputedStyle(de),bg=csB.backgroundColor;if(mode!=='flow'){var locked=csB.overflowY==='hidden'||csD.overflowY==='hidden'||csB.overflowY==='clip'||csD.overflowY==='clip';var sh=Math.max(b.scrollHeight,de.scrollHeight);if(!locked&&sh>window.innerHeight+4){mode='flow';de.style.overflowY='hidden';b.style.overflowY='hidden';}else{mode='app';}}var msg=mode==='flow'?{type:'ihub:panel-layout',mode:'flow',height:Math.max(200,Math.ceil(Math.max(b.scrollHeight,de.scrollHeight))),bg:bg}:{type:'ihub:panel-layout',mode:'app',bg:bg};var key=msg.mode+':'+(msg.height||0)+':'+(msg.bg||'');if(key!==lastKey){lastKey=key;try{window.parent.postMessage(msg,'*');}catch(_){}}});}function apply(m){if(!m||m.type!=='ihub:theme')return;var r=document.documentElement;if(m.theme==='light'||m.theme==='dark')r.setAttribute('data-theme',m.theme);var t=m.tokens;if(t&&typeof t==='object'){for(var k in t){if(Object.prototype.hasOwnProperty.call(t,k)&&k.slice(0,2)==='--'&&typeof t[k]==='string'){r.style.setProperty(k,t[k]);}}}report();}window.addEventListener('message',function(e){apply(e.data);if(e.data&&e.data.type==='ihub:measure')report();});try{if(window.parent!==window)window.parent.postMessage({type:'ihub:theme-ready'},'*');}catch(_){}function start(){if(hooked)return;hooked=true;if(typeof ResizeObserver!=='undefined'){var ro=new ResizeObserver(function(){report();});ro.observe(document.documentElement);ro.observe(document.body);}if(typeof MutationObserver!=='undefined'){new MutationObserver(function(){if(mode!=='flow')report();}).observe(document.body,{childList:true,subtree:true});}window.addEventListener('load',report);report();setTimeout(report,300);setTimeout(report,1000);setTimeout(report,2500);}if(document.body)start();else document.addEventListener('DOMContentLoaded',start);})();</script></head>`

func injectThemeBridge(data []byte) []byte {
	s := string(data)
	if strings.Contains(s, `id="ihub-theme-bridge"`) {
		return data
	}
	idx := strings.LastIndex(strings.ToLower(s), "</head>")
	if idx < 0 {
		return append([]byte(pluginThemeBridgeJS[:len(pluginThemeBridgeJS)-len("</head>")]), data...)
	}
	return []byte(s[:idx] + pluginThemeBridgeJS + s[idx+len("</head>"):])
}

// standaloneShellHTML renders a minimal chromeless page ON THE PLUGIN'S OWN ORIGIN that frames
// the real plugin HTML (`embed=1`, fetched as an iframe so Sec-Fetch-Dest=iframe bypasses the shell).
// URL in the browser address bar therefore stays the clean plugin URL (http://<id>.ihub.localhost:<port>/)
// while inner HTML runs in its native iframe viewport (no root-CSS compositing side effects).
func standaloneShellHTML(lang, theme, innerSrc, title string) []byte {
	if theme != "light" {
		theme = "dark"
	}
	bg, line := "#1a1b1e", "#2d3139" // ihub default dark --ink-1 / --ink-line
	if theme == "light" {
		bg, line = "#f6f3ec", "#dfd9cc"
	}
	src := html.EscapeString(innerSrc)
	docTitle := html.EscapeString(title)
	return []byte(`<!doctype html><html lang="` + lang + `" data-theme="` + theme + `"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>` + docTitle + `</title><style>html,body{margin:0;height:100%;background:` + bg + `}body{box-sizing:border-box;padding:16px 20px}.ihub-shell{box-sizing:border-box;max-width:1320px;height:100%;margin:0 auto;display:flex;flex-direction:column}.ihub-shell iframe{flex:1 1 auto;min-height:0;width:100%;box-sizing:border-box;border:1px solid ` + line + `;border-radius:10px;background:` + bg + `}@media(max-width:640px){body{padding:8px}}</style></head><body><div class="ihub-shell"><iframe id="f" src="` + src + `" allow="clipboard-write" title="` + docTitle + `"></iframe></div><script>(function(){var f=document.getElementById('f');function sendTheme(){if(f.contentWindow){f.contentWindow.postMessage({type:'ihub:theme',theme:'` + theme + `'},window.location.origin);}}window.addEventListener('message',function(e){if(e.source===f.contentWindow&&e.data&&e.data.type==='ihub:theme-ready'){sendTheme();}});f.addEventListener('load',sendTheme);})();</script></body></html>`)
}

func wantsStandaloneShell(r *http.Request) bool {
	switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("embed"))) {
	case "1", "true":
		return false
	}
	switch strings.ToLower(strings.TrimSpace(r.URL.Query().Get("standalone"))) {
	case "1", "true":
		return true
	case "0", "false":
		return false
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest")), "document")
}
