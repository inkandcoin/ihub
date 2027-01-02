package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestP1PopoutShortcutsTrayPeekAndNewTab(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	mgr := plugin.NewManager(paths)
	defer mgr.Close()

	var poppedURL, poppedTitle string
	var reloadedShortcuts map[string]string
	trayRefreshed := false

	h := NewHandler(Dependencies{
		Paths:   paths,
		Wall:    wall.NewStore(paths),
		Plugins: mgr,
		Mode:    "desktop",
		WindowHooks: WindowHooks{
			OpenPopout: func(u, title string) {
				poppedURL = u
				poppedTitle = title
			},
			ReloadShortcuts: func(m map[string]string) {
				reloadedShortcuts = m
			},
			RefreshTrayStatus: func() {
				trayRefreshed = true
			},
		},
	})

	// 1. Pop-out rejects arbitrary external origins, allows local and *.ihub.localhost origins
	reqBad := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/api/window/popout", strings.NewReader(`{"url":"https://evil.example.com/","title":"Bad"}`))
	recBad := httptest.NewRecorder()
	h.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for external popout URL, got %d body=%s", recBad.Code, recBad.Body.String())
	}

	reqPlug := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/api/window/popout", strings.NewReader(`{"url":"http://rss.ihub.localhost:8790/","title":"RSS"}`))
	recPlug := httptest.NewRecorder()
	h.ServeHTTP(recPlug, reqPlug)
	if recPlug.Code != http.StatusOK || poppedURL != "http://rss.ihub.localhost:8790/" || poppedTitle != "RSS" {
		t.Fatalf("plugin popout failed: code=%d url=%q title=%q body=%s", recPlug.Code, poppedURL, poppedTitle, recPlug.Body.String())
	}

	reqRel := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/api/window/popout", strings.NewReader(`{"url":"/capsules/demo.html","title":"Demo"}`))
	recRel := httptest.NewRecorder()
	h.ServeHTTP(recRel, reqRel)
	if recRel.Code != http.StatusOK || poppedURL != "http://127.0.0.1:8790/capsules/demo.html" {
		t.Fatalf("relative capsule popout failed: code=%d url=%q", recRel.Code, poppedURL)
	}

	// 2. PUT /api/settings persists shortcuts & tray_status_cell and triggers desktop reload hooks
	tok, err := EnsureManagementToken(paths)
	if err != nil {
		t.Fatal(err)
	}
	body := `{"shortcuts":{"Option+Shift+V":"clipboard"},"tray_status_cell":"vitals"}`
	reqSet := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8790/api/settings", strings.NewReader(body))
	reqSet.Header.Set(managementTokenHeader, tok)
	recSet := httptest.NewRecorder()
	h.ServeHTTP(recSet, reqSet)
	if recSet.Code != http.StatusOK {
		t.Fatalf("PUT /api/settings failed: %d %s", recSet.Code, recSet.Body.String())
	}
	if reloadedShortcuts["Option+Shift+V"] != "clipboard" {
		t.Fatalf("expected ReloadShortcuts to fire, got %+v", reloadedShortcuts)
	}
	if !trayRefreshed {
		t.Fatalf("expected RefreshTrayStatus to fire")
	}

	// Verify GET /api/settings returns them cleanly
	recGet := httptest.NewRecorder()
	h.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8790/api/settings", nil))
	var got struct {
		Settings struct {
			Shortcuts      map[string]string `json:"shortcuts"`
			TrayStatusCell string            `json:"tray_status_cell"`
		} `json:"settings"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Settings.Shortcuts["Option+Shift+V"] != "clipboard" || got.Settings.TrayStatusCell != "vitals" {
		t.Fatalf("unexpected settings roundtrip: %+v", got.Settings)
	}

	// 3. GET /newtab redirects to wall root
	recNT := httptest.NewRecorder()
	h.ServeHTTP(recNT, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8790/newtab", nil))
	if recNT.Code != http.StatusFound || recNT.Header().Get("Location") != "/" {
		t.Fatalf("expected 302 -> /, got %d loc=%q", recNT.Code, recNT.Header().Get("Location"))
	}
}
