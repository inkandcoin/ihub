package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/launcher"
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

	var poppedOpts launcher.PopoutOptions
	var pinTarget, closeTarget string
	var pinValue bool
	var reloadedShortcuts map[string]string
	trayRefreshed := false

	h := NewHandler(Dependencies{
		Paths:   paths,
		Wall:    wall.NewStore(paths),
		Plugins: mgr,
		Mode:    "desktop",
		WindowHooks: WindowHooks{
			OpenPopout: func(opts launcher.PopoutOptions) {
				poppedOpts = opts
			},
			SetPopoutPinned: func(targetURL string, aot bool) bool {
				pinTarget = targetURL
				pinValue = aot
				return true
			},
			ClosePopout: func(targetURL string) bool {
				closeTarget = targetURL
				return true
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

	reqPlug := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/api/window/popout", strings.NewReader(`{"url":"http://rss.ihub.localhost:8790/card.html?id=7","title":"RSS","width":290,"height":310,"frameless":true,"state_key":"rss:7"}`))
	recPlug := httptest.NewRecorder()
	h.ServeHTTP(recPlug, reqPlug)
	if recPlug.Code != http.StatusOK || poppedOpts.URL != "http://rss.ihub.localhost:8790/card.html?id=7" || poppedOpts.Title != "RSS" || poppedOpts.Width != 290 || !poppedOpts.Frameless || poppedOpts.StateKey != "rss:7" {
		t.Fatalf("plugin popout failed: code=%d opts=%+v body=%s", recPlug.Code, poppedOpts, recPlug.Body.String())
	}

	reqRel := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8790/api/window/popout", strings.NewReader(`{"url":"/capsules/demo.html","title":"Demo"}`))
	recRel := httptest.NewRecorder()
	h.ServeHTTP(recRel, reqRel)
	if recRel.Code != http.StatusOK || poppedOpts.URL != "http://127.0.0.1:8790/capsules/demo.html" {
		t.Fatalf("relative capsule popout failed: code=%d opts=%+v", recRel.Code, poppedOpts)
	}

	// Self-scoped popout pin toggle on plugin origin
	reqPin := httptest.NewRequest(http.MethodPost, "http://rss.ihub.localhost:8790/__ihub/window/pin", strings.NewReader(`{"always_on_top":false}`))
	reqPin.Header.Set("Origin", "http://rss.ihub.localhost:8790")
	reqPin.Header.Set("Referer", "http://rss.ihub.localhost:8790/card.html?id=7")
	recPin := httptest.NewRecorder()
	h.ServeHTTP(recPin, reqPin)
	if recPin.Code != http.StatusOK || pinTarget != "http://rss.ihub.localhost:8790/card.html?id=7" || pinValue {
		t.Fatalf("popout pin toggle failed: code=%d target=%q val=%v body=%s", recPin.Code, pinTarget, pinValue, recPin.Body.String())
	}

	reqClose := httptest.NewRequest(http.MethodPost, "http://rss.ihub.localhost:8790/__ihub/window/close", nil)
	reqClose.Header.Set("Origin", "http://rss.ihub.localhost:8790")
	reqClose.Header.Set("Referer", "http://rss.ihub.localhost:8790/card.html?id=7")
	recClose := httptest.NewRecorder()
	h.ServeHTTP(recClose, reqClose)
	if recClose.Code != http.StatusOK || closeTarget != "http://rss.ihub.localhost:8790/card.html?id=7" {
		t.Fatalf("popout close failed: code=%d target=%q body=%s", recClose.Code, closeTarget, recClose.Body.String())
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
