package server

import (
	"html"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/web"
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
const pluginThemeBridgeJS = `<script id="ihub-theme-bridge">(function(){var lastKey='',pending=false,hooked=false;function contentH(){var b=document.body,best=0,kids=b.children;for(var i=0;i<kids.length;i++){var el=kids[i];if(el.id==='ihub-theme-bridge')continue;var cs=getComputedStyle(el);if(cs.position==='fixed'||cs.display==='none'||cs.visibility==='hidden')continue;var r=el.getBoundingClientRect();if(r.height>0&&r.bottom>best)best=r.bottom;}var csB=getComputedStyle(b),pb=parseFloat(csB.paddingBottom)||0;return Math.max(best+pb,160);}function report(){if(pending)return;pending=true;requestAnimationFrame(function(){pending=false;if(window.parent===window||!document.body)return;var b=document.body,csB=getComputedStyle(b),ov=csB.overflowY,locked=ov==='hidden'||ov==='clip'||ov==='scroll';var mode=locked?'app':'flow',msg;if(mode==='flow'){msg={type:'ihb:panel-layout',mode:'flow',height:Math.ceil(contentH()),bg:csB.backgroundColor};}else{msg={type:'ihb:panel-layout',mode:'app',bg:csB.backgroundColor};}var key=msg.mode+':'+(msg.height||0)+':'+(msg.bg||'');if(key!==lastKey){lastKey=key;try{window.parent.postMessage(msg,'*');}catch(_){}}});}function apply(m){if(!m||m.type!=='ihb:theme')return;var r=document.documentElement;if(m.theme==='light'||m.theme==='dark')r.setAttribute('data-theme',m.theme);var t=m.tokens;if(t&&typeof t==='object'){for(var k in t){if(Object.prototype.hasOwnProperty.call(t,k)&&k.slice(0,2)==='--'&&typeof t[k]==='string'){r.style.setProperty(k,t[k]);}}}report();}window.addEventListener('message',function(e){apply(e.data);if(e.data&&e.data.type==='ihb:measure')report();});try{if(window.parent!==window)window.parent.postMessage({type:'ihub:theme-ready'},'*');}catch(_){}function start(){if(hooked)return;hooked=true;if(typeof ResizeObserver!=='undefined'){var ro=new ResizeObserver(function(){report();});if(document.body)ro.observe(document.body);}window.addEventListener('load',function(){report();setTimeout(report,150);setTimeout(report,600);});setTimeout(report,120);}if(document.readyState==='complete')start();else window.addEventListener('load',start);})();</script></head>`

var (
	inkTokensOnce sync.Once
	inkTokenRules []cssTokenRule
	cssRuleRe     = regexp.MustCompile(`(?s)([^{}]+)\{([^{}]*)\}`)
	inkVarRe      = regexp.MustCompile(`(--ink-[a-zA-Z0-9-]+)\s*:\s*([^;]+)`)
	titleTagRe    = regexp.MustCompile(`(?is)<title>.*?</title>`)
)

type cssTokenRule struct {
	sel   string
	props map[string]string
}

func loadInkTokenRules() {
	inkTokensOnce.Do(func() {
		entries, err := fs.Glob(web.FS, "dist/assets/*.css")
		if err != nil {
			return
		}
		sort.Strings(entries)
		for _, name := range entries {
			data, err := fs.ReadFile(web.FS, name)
			if err != nil {
				continue
			}
			for _, m := range cssRuleRe.FindAllStringSubmatch(string(data), -1) {
				sel := strings.ReplaceAll(m[1], " ", "")
				sel = strings.NewReplacer("'", "", `"`, "").Replace(sel)
				if !strings.HasPrefix(sel, ":root") || !strings.Contains(m[2], "--ink-") {
					continue
				}
				props := map[string]string{}
				for _, vm := range inkVarRe.FindAllStringSubmatch(m[2], -1) {
					props[vm[1]] = strings.TrimSpace(vm[2])
				}
				inkTokenRules = append(inkTokenRules, cssTokenRule{sel: sel, props: props})
			}
		}
	})
}

// hostInkTokensCSS resolves the host --ink-* custom properties for (theme, skin) in cascade order.
func hostInkTokensCSS(theme, skin string) string {
	loadInkTokenRules()
	if theme != "light" {
		theme = "dark"
	}
	merged := map[string]string{}
	applySel := func(target string) {
		for _, r := range inkTokenRules {
			if r.sel == target {
				for k, v := range r.props {
					merged[k] = v
				}
			}
		}
	}
	applySel(":root")
	if theme == "light" {
		applySel(":root[data-theme=light]")
	}
	if skin != "" && skin != "ihub" {
		applySel(":root[data-skin=" + skin + "][data-theme=" + theme + "]")
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte(':')
		b.WriteString(merged[k])
		b.WriteByte(';')
	}
	return b.String()
}

func setHTMLSkinAttr(data []byte, skin string) []byte {
	if skin == "" {
		return data
	}
	s := string(data)
	loc := htmlTagRe.FindStringIndex(s)
	if loc == nil {
		return data
	}
	tag := s[loc[0]:loc[1]]
	skinAttrRe := regexp.MustCompile(`\sdata-skin="[^"]*"`)
	if skinAttrRe.MatchString(tag) {
		tag = skinAttrRe.ReplaceAllString(tag, ` data-skin="`+html.EscapeString(skin)+`"`)
	} else {
		tag = strings.TrimSuffix(tag, ">") + ` data-skin="` + html.EscapeString(skin) + `">`
	}
	return []byte(s[:loc[0]] + tag + s[loc[1]:])
}

// renderDirectStandaloneHTML returns plugin HTML for a top-level browser tab without any iframe shell.
// It pre-injects host theme attributes and --ink-* variables so first paint already has the right skin.
func renderDirectStandaloneHTML(data []byte, theme, skin, title, lang string) []byte {
	data = setHTMLThemeAttr(data, theme)
	data = localizeHTMLLang(data, lang)
	data = setHTMLSkinAttr(data, skin)
	s := string(data)
	if titleTagRe.MatchString(s) {
		s = titleTagRe.ReplaceAllStringFunc(s, func(string) string {
			return "<title>" + html.EscapeString(title) + "</title>"
		})
	} else {
		s = strings.Replace(s, "<head>", "<head><title>"+html.EscapeString(title)+"</title>", 1)
	}
	themeAttr := "dark"
	if theme == "light" {
		themeAttr = "light"
	}
	extra := `<style id="ihub-host-tokens">:root{` + hostInkTokensCSS(themeAttr, skin) + `}</style>` +
		`<script>(function(){var curKey=(document.documentElement.getAttribute('data-theme')||'dark')+'|'+(document.documentElement.getAttribute('data-skin')||'');var busy=false;function applyTheme(p){if(!p)return;var key=(p.theme||'dark')+'|'+(p.skin||'');if(key===curKey)return;curKey=key;var r=document.documentElement;r.setAttribute('data-theme',p.theme||'dark');if(p.skin)r.setAttribute('data-skin',p.skin);var st=document.getElementById('ihub-host-tokens');if(st&&p.css)st.textContent=':root{'+p.css+'}';try{window.dispatchEvent(new MessageEvent('message',{data:{type:'ihb:theme',theme:p.theme,skin:p.skin}}));}catch(_){}}function refresh(){if(busy||document.visibilityState!=='visible')return;busy=true;fetch('/__ihub/theme',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(applyTheme).catch(function(){}).then(function(){busy=false;});}document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible')refresh();});window.addEventListener('focus',refresh);setInterval(refresh,2000);function initialSync(){window.dispatchEvent(new MessageEvent('message',{data:{type:'ihb:theme',theme:document.documentElement.getAttribute('data-theme')||'dark'}}));}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',initialSync);}else{initialSync();}window.addEventListener('load',function(){setTimeout(initialSync,30);setTimeout(refresh,200);});})();</script></body>`
	idx := strings.LastIndex(strings.ToLower(s), "</body>")
	if idx < 0 {
		return []byte(s + extra)
	}
	return []byte(s[:idx] + extra + s[idx+len("</body>"):])
}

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

// wantsDirectPanelDocument reports whether this request is a top-level browser navigation
// to the panel entry (as opposed to an embedded iframe or explicit embed=1).
func wantsDirectPanelDocument(r *http.Request) bool {
	if strings.ToLower(strings.TrimSpace(r.URL.Query().Get("embed"))) == "1" {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest")), "document")
}
