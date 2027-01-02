package server

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/web"
)

func TestLocalizeHTMLLangVariants(t *testing.T) {
	cases := []struct{ in, lang, want string }{
		{`<!doctype html><html lang="en"><head></head>`, "zh-CN", `<html lang="zh-CN">`},
		{`<html lang="zh-CN" data-theme="dark">`, "en", `<html lang="en" data-theme="dark">`},
		{`<html>`, "zh-CN", `<html lang="zh-CN">`},
		{`<HTML LANG='en'>`, "zh-CN", `<HTML lang="zh-CN">`},
	}
	for _, tc := range cases {
		got := string(localizeHTMLLang([]byte(tc.in), tc.lang))
		if !strings.Contains(got, tc.want) {
			t.Errorf("localizeHTMLLang(%q) = %q, want containing %q", tc.in, got, tc.want)
		}
	}
}

func TestMainIndexAndPluginPanelLanguageHeaders(t *testing.T) {
	h, paths, plugMgr := newMgmtTestHandler(t)

	// Set config locale zh-CN in ihub.yaml
	cfgPath := paths.ConfigFile
	if err := os.WriteFile(cfgPath, []byte("version: 1\nlocale: zh-CN\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	get := func(rawURL string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, rawURL, nil)
		req.RemoteAddr = "127.0.0.1:53000"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	for _, u := range []string{"http://127.0.0.1:8790/", "http://127.0.0.1:8790/index.html", "http://127.0.0.1:8790/workbench/deep-link"} {
		rec := get(u)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status %d", u, rec.Code)
		}
		if got := rec.Header().Get("Content-Language"); got != "zh-CN" {
			t.Errorf("%s Content-Language = %q, want zh-CN", u, got)
		}
		if !strings.Contains(rec.Body.String(), `<html lang="zh-CN">`) {
			t.Errorf("%s missing lang zh-CN: %s", u, rec.Body.String()[:80])
		}
	}

	// Explicit query override to English
	recEN := get("http://127.0.0.1:8790/?locale=en")
	if recEN.Header().Get("Content-Language") != "en" || !strings.Contains(recEN.Body.String(), `<html lang="en">`) {
		t.Fatalf("en override failed: %v %s", recEN.Header(), recEN.Body.String()[:80])
	}

	// Verify static embedded JS assets still served as JS (not HTML)
	webFS, _ := fs.Sub(web.FS, "dist")
	entries, err := fs.ReadDir(webFS, "assets")
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected web assets dir: %v", err)
	}
	var jsName string
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".js") {
			jsName = "assets/" + e.Name()
			break
		}
	}
	if jsName != "" {
		recJS := get("http://127.0.0.1:8790/" + jsName)
		if recJS.Code != http.StatusOK || strings.Contains(strings.ToLower(recJS.Header().Get("Content-Type")), "text/html") {
			t.Fatalf("static JS served incorrectly: %d %s", recJS.Code, recJS.Header().Get("Content-Type"))
		}
		if got := recJS.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
			t.Errorf("hashed asset Cache-Control = %q, want immutable", got)
		}
	}

	// Normal workbench HTML must not include the launcher skeleton.
	normalBody := get("http://127.0.0.1:8790/").Body.String()
	if strings.Contains(normalBody, "--sk-bg") {
		t.Errorf("normal index.html unexpectedly contains launcher skeleton")
	}

	// Launcher HTML injects zero-JS skeleton with active theme from ihub.yaml.
	launcherDark := get("http://127.0.0.1:8790/?view=launcher").Body.String()
	if !strings.Contains(launcherDark, "--sk-bg:#1a1b1e") || !strings.Contains(launcherDark, `data-theme="dark"`) || !strings.Contains(launcherDark, `<html lang="zh-CN"`) {
		t.Fatalf("launcher dark skeleton missing expected theme/lang/shell")
	}
	if err := os.WriteFile(cfgPath, []byte("version: 1\nlocale: zh-CN\nwall:\n  theme: light\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	launcherLight := get("http://127.0.0.1:8790/?view=launcher").Body.String()
	if !strings.Contains(launcherLight, "--sk-bg:#f6f3ec") || !strings.Contains(launcherLight, `data-theme="light"`) {
		t.Fatalf("launcher light skeleton missing expected theme")
	}

	// Plugin panel static HTML with <html lang="en"> rewritten to configured locale
	plugDir := filepath.Join(t.TempDir(), "lang-demo-src")
	if err := os.MkdirAll(filepath.Join(plugDir, "panel"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(plugDir, "manifest.json"), []byte(`{"id":"lang-demo","version":"0.1.0","command":["python3","s.py"],"panel":"panel"}`), 0o644)
	_ = os.WriteFile(filepath.Join(plugDir, "s.py"), []byte("print(1)"), 0o755)
	_ = os.WriteFile(filepath.Join(plugDir, "panel", "index.html"), []byte(`<!doctype html><html lang="en"><head><title>x</title></head><body>hi</body></html>`), 0o644)
	_ = os.WriteFile(filepath.Join(plugDir, "panel", "app.js"), []byte(`console.log(1)`), 0o644)
	if _, _, err := plugMgr.Link(plugDir, true); err != nil {
		t.Fatalf("link lang-demo plugin failed: %v", err)
	}

	panelRec := get("http://lang-demo.ihub.localhost:8790/")
	if panelRec.Code != http.StatusOK {
		t.Fatalf("panel status %d: %s", panelRec.Code, panelRec.Body.String())
	}
	if panelRec.Header().Get("Content-Language") != "zh-CN" || !strings.Contains(string(htmlTagRe.Find(panelRec.Body.Bytes())), `lang="zh-CN"`) {
		t.Fatalf("panel HTML lang not localized: %v %s", panelRec.Header(), panelRec.Body.String())
	}
	if panelRec.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("panel CSP header missing")
	}

	// Plugin static JS keeps JS content-type and is not rewritten
	jsRec := get("http://lang-demo.ihub.localhost:8790/app.js")
	if jsRec.Code != http.StatusOK || strings.Contains(jsRec.Body.String(), "<html") {
		t.Fatalf("plugin JS asset altered: %d %s", jsRec.Code, jsRec.Body.String())
	}
}

func TestPluginThemeBridgeAndInitialDataTheme(t *testing.T) {
	raw := []byte(`<!doctype html><html lang="zh-CN"><head><title>x</title></head><body>hi</body></html>`)
	out := setHTMLThemeAttr(raw, "dark")
	if !strings.Contains(string(out), `data-theme="dark"`) {
		t.Fatalf("expected data-theme=dark injected, got %s", out)
	}
	// Re-apply with light replaces dark instead of duplicating attributes.
	out2 := setHTMLThemeAttr(out, "light")
	if strings.Count(string(out2), "data-theme=") != 1 || !strings.Contains(string(out2), `data-theme="light"`) {
		t.Fatalf("expected single data-theme=light after replace, got %s", out2)
	}

	b1 := injectThemeBridge(out2)
	b2 := injectThemeBridge(b1)
	if strings.Count(string(b2), `id="ihub-theme-bridge"`) != 1 {
		t.Fatalf("theme bridge script must be injected once, got %d", strings.Count(string(b2), `id="ihub-theme-bridge"`))
	}
	if !strings.Contains(string(b2), "style.setProperty") || !strings.Contains(string(b2), "</script></head>") {
		t.Fatalf("bridge script must set CSS variables before </head>")
	}
}

func TestDirectStandaloneTitleEscaping(t *testing.T) {
	out := string(renderDirectStandaloneHTML([]byte("<html><head><title>old</title></head><body>hi</body></html>"), "light", "moss", `行情 <b>x</b> · ihub`, "zh-CN"))
	if !strings.Contains(out, `<title>行情 &lt;b&gt;x&lt;/b&gt; · ihub</title>`) {
		t.Fatalf("standalone shell title must be HTML-escaped, got %s", out)
	}
	if !strings.Contains(out, `data-theme="light"`) || !strings.Contains(out, `data-skin="moss"`) {
		t.Fatalf("expected theme and skin attributes, got %s", out)
	}
}

func TestDirectStandaloneRendering(t *testing.T) {
	raw := []byte(`<!doctype html><html lang="zh-CN"><head><title>Old</title></head><body><div>x</div></body></html>`)
	out := string(renderDirectStandaloneHTML(raw, "light", "sublucis", `书签 <b>x</b> · ihub`, "zh-CN"))
	if strings.Contains(out, "<iframe") || strings.Contains(out, "ihub-shell") {
		t.Fatalf("direct standalone must not contain iframe shell: %s", out)
	}
	if !strings.Contains(out, `<html lang="zh-CN" data-theme="light" data-skin="sublucis">`) && !strings.Contains(out, `data-theme="light"`) || !strings.Contains(out, `data-skin="sublucis"`) {
		t.Fatalf("missing theme/skin attrs: %s", out[:300])
	}
	if !strings.Contains(out, "<title>书签 &lt;b&gt;x&lt;/b&gt; · ihub</title>") {
		t.Fatalf("title not replaced/escaped: %s", out[:300])
	}
	if !strings.Contains(out, `id="ihub-host-tokens"`) || !strings.Contains(out, "--ink-1:") {
		t.Fatalf("host tokens missing: %s", out)
	}
	tokens := hostInkTokensCSS("dark", "moss")
	if !strings.Contains(tokens, "--ink-bg") && !strings.Contains(tokens, "--ink-1:") {
		t.Fatalf("expected moss dark ink tokens, got %s", tokens)
	}

}

func TestWantsDirectPanelDocument(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "http://links.ihub.localhost:8790/", nil)
	r.Header.Set("Sec-Fetch-Dest", "document")
	if !wantsDirectPanelDocument(r) {
		t.Fatal("top-level document request should render direct panel")
	}
	r.Header.Set("Sec-Fetch-Dest", "iframe")
	if wantsDirectPanelDocument(r) {
		t.Fatal("iframe request must not trigger direct top-level document")
	}
}
