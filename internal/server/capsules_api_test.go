package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCapsuleManagementAPI(t *testing.T) {
	h, paths, _ := newMgmtTestHandler(t)
	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}

	do := func(method, rawURL string, body any) *httptest.ResponseRecorder {
		var reader *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, rawURL, reader)
		req.Host = "127.0.0.1:8790"
		req.RemoteAddr = "127.0.0.1:53000"
		if method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions {
			req.Header.Set("X-IHub-Management-Token", tok)
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// Unauthenticated management write -> 401
	reqNo := httptest.NewRequest(http.MethodPost, "/api/capsules/import", strings.NewReader(`{}`))
	reqNo.RemoteAddr = "127.0.0.1:53000"
	recNo := httptest.NewRecorder()
	h.ServeHTTP(recNo, reqNo)
	if recNo.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without management token, got %d", recNo.Code)
	}

	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

	// 1. Import v1
	rec := do(http.MethodPost, "/api/capsules/import", map[string]any{
		"filename":       "demo.html",
		"content_base64": b64("<html><head><title>Demo Page</title></head><body>v1</body></html>"),
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("import failed: %d %s", rec.Code, rec.Body.String())
	}

	// Same content import again -> unchanged (not renamed)
	rec2 := do(http.MethodPost, "/api/capsules/import", map[string]any{
		"filename":       "demo.html",
		"content_base64": b64("<html><head><title>Demo Page</title></head><body>v1</body></html>"),
	})
	var imp2 map[string]any
	_ = json.Unmarshal(rec2.Body.Bytes(), &imp2)
	if imp2["unchanged"] != true {
		t.Fatalf("expected unchanged=true on identical import, got %v", imp2)
	}

	// Different content without replace -> demo-2.html
	rec3 := do(http.MethodPost, "/api/capsules/import", map[string]any{
		"filename":       "demo.html",
		"content_base64": b64("<html><body>other</body></html>"),
	})
	var imp3 map[string]any
	_ = json.Unmarshal(rec3.Body.Bytes(), &imp3)
	if imp3["relpath"] != "demo-2.html" {
		t.Fatalf("expected collision rename demo-2.html, got %v", imp3["relpath"])
	}

	// Replace demo.html with v2 -> creates .bak of v1 and has_backup=true
	recRep := do(http.MethodPost, "/api/capsules/import", map[string]any{
		"filename":       "demo.html",
		"replace":        true,
		"content_base64": b64("<html><body>v2</body></html>"),
	})
	if recRep.Code != http.StatusOK {
		t.Fatalf("replace import failed: %s", recRep.Body.String())
	}
	var listRes struct {
		Enabled  bool `json:"enabled"`
		Capsules []struct {
			Path      string         `json:"path"`
			Title     string         `json:"title"`
			Icon      string         `json:"icon"`
			Enabled   bool           `json:"enabled"`
			HasBackup bool           `json:"has_backup"`
			Meta      map[string]any `json:"meta"`
		} `json:"capsules"`
	}
	_ = json.Unmarshal(do(http.MethodGet, "/api/capsules", nil).Body.Bytes(), &listRes)
	find := func(p string) int {
		for i, c := range listRes.Capsules {
			if c.Path == p {
				return i
			}
		}
		return -1
	}
	di := find("demo.html")
	if di < 0 || !listRes.Capsules[di].HasBackup {
		t.Fatalf("expected has_backup=true on demo.html, list=%+v", listRes.Capsules)
	}

	// Restore backup -> file content returns to v1
	if r := do(http.MethodPost, "/api/capsules/restore", map[string]any{"relpath": "demo.html"}); r.Code != http.StatusOK {
		t.Fatalf("restore failed: %s", r.Body.String())
	}
	if b, err := os.ReadFile(filepath.Join(paths.CapsulesDir, "demo.html")); err != nil || !strings.Contains(string(b), "v1") {
		t.Fatalf("restored file content = %q err=%v", string(b), err)
	}

	// Meta: invalid icon rejected
	if r := do(http.MethodPost, "/api/capsules/meta", map[string]any{"relpath": "demo.html", "icon": "javascript:alert(1)"}); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for javascript: icon, got %d", r.Code)
	}
	// Meta: valid fields saved and reflected
	if r := do(http.MethodPost, "/api/capsules/meta", map[string]any{
		"relpath": "demo.html", "title": "我的演示", "icon": "🧪", "description": "测试描述", "order": 3,
	}); r.Code != http.StatusOK {
		t.Fatalf("meta save failed: %s", r.Body.String())
	}
	_ = json.Unmarshal(do(http.MethodGet, "/api/capsules", nil).Body.Bytes(), &listRes)
	di = find("demo.html")
	if listRes.Capsules[di].Title != "我的演示" || listRes.Capsules[di].Icon != "🧪" || listRes.Capsules[di].Meta["title"] != "我的演示" {
		t.Fatalf("meta not reflected: %+v", listRes.Capsules[di])
	}

	// Toggle disabled
	if r := do(http.MethodPost, "/api/capsules/toggle", map[string]any{"relpath": "demo.html", "enabled": false}); r.Code != http.StatusOK {
		t.Fatal("toggle failed")
	}
	_ = json.Unmarshal(do(http.MethodGet, "/api/capsules", nil).Body.Bytes(), &listRes)
	if listRes.Capsules[find("demo.html")].Enabled {
		t.Fatal("expected enabled=false after toggle")
	}

	// PUT /api/settings capsules_connect_hosts -> written to ihub.yaml and applied to CSP
	rBad := do(http.MethodPut, "/api/settings", map[string]any{"capsules_connect_hosts": []string{"http://127.0.0.1:*"}})
	if rBad.Code == http.StatusOK {
		t.Fatal("expected invalid wildcard/scheme connect host to fail")
	}
	rGood := do(http.MethodPut, "/api/settings", map[string]any{"capsules_connect_hosts": []string{"127.0.0.1:11434"}})
	if rGood.Code != http.StatusOK {
		t.Fatalf("valid connect hosts failed: %s", rGood.Body.String())
	}
	cfgYAML, _ := os.ReadFile(paths.ConfigFile)
	if !strings.Contains(string(cfgYAML), "11434") {
		t.Fatalf("ihub.yaml missing connect host:\n%s", string(cfgYAML))
	}
	capGet := do(http.MethodGet, "/capsules/demo.html", nil)
	if csp := capGet.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "http://127.0.0.1:11434") {
		t.Fatalf("CSP missing connect-src host: %s", csp)
	}

	// OPTIONS / HEAD support for WebDAV-style savers
	optReq := httptest.NewRequest(http.MethodOptions, "/capsules/demo.html", nil)
	optRec := httptest.NewRecorder()
	h.ServeHTTP(optRec, optReq)
	if optRec.Header().Get("DAV") != "1" {
		t.Fatalf("expected DAV header on OPTIONS, got %v", optRec.Header())
	}
	headReq := httptest.NewRequest(http.MethodHead, "/capsules/demo.html", nil)
	headRec := httptest.NewRecorder()
	h.ServeHTTP(headRec, headReq)
	if headRec.Header().Get("ETag") == "" || headRec.Body.Len() != 0 {
		t.Fatalf("HEAD should return ETag and empty body, got etag=%q len=%d", headRec.Header().Get("ETag"), headRec.Body.Len())
	}

	// Safe upgrade for standard directory capsule preserves data/ and creates .bak
	_ = os.MkdirAll(filepath.Join(paths.CapsulesDir, "dirapp", "data"), 0o755)
	_ = os.WriteFile(filepath.Join(paths.CapsulesDir, "dirapp", "index.html"), []byte("<html>v1</html>"), 0o644)
	_ = os.WriteFile(filepath.Join(paths.CapsulesDir, "dirapp", "data", "keep.json"), []byte("1"), 0o644)

	upgRec := do(http.MethodPost, "/api/capsules/upgrade", map[string]any{
		"relpath": "dirapp/index.html",
		"content": "<html>v2</html>",
	})
	if upgRec.Code != http.StatusOK {
		t.Fatalf("upgrade failed: %d %s", upgRec.Code, upgRec.Body.String())
	}
	if b, _ := os.ReadFile(filepath.Join(paths.CapsulesDir, "dirapp", "data", "keep.json")); string(b) != "1" {
		t.Fatalf("data/ must survive upgrade, got %q", string(b))
	}

	// Self-contained capsule (TiddlyWiki) MUST be locked against upgrade and replace-import
	twRec := do(http.MethodPost, "/api/capsules/import", map[string]any{
		"filename": "mywiki.html",
		"content":  `<!doctype html><meta name="application-name" content="TiddlyWiki"><body>notes</body>`,
	})
	if twRec.Code != http.StatusOK {
		t.Fatalf("import self-contained failed: %s", twRec.Body.String())
	}
	if r := do(http.MethodPost, "/api/capsules/upgrade", map[string]any{"relpath": "mywiki.html", "content": "<html>empty</html>"}); r.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict upgrading self-contained capsule, got %d %s", r.Code, r.Body.String())
	}
	if r := do(http.MethodPost, "/api/capsules/import", map[string]any{"filename": "mywiki.html", "content": "<html>empty</html>", "replace": true}); r.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict replace-importing self-contained capsule, got %d %s", r.Code, r.Body.String())
	}

	// Delete directory capsule keeping data
	delRec := do(http.MethodPost, "/api/capsules/delete", map[string]any{"relpath": "dirapp/index.html", "remove_data": false})
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete failed: %s", delRec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(paths.CapsulesDir, "dirapp", "data", "keep.json")); err != nil {
		t.Fatal("data should be kept when remove_data=false")
	}
	if _, err := os.Stat(filepath.Join(paths.CapsulesDir, "dirapp", "index.html")); !os.IsNotExist(err) {
		t.Fatal("entry html should be deleted")
	}
}
