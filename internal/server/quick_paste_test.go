package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/plugin"
	"github.com/inkandcoin/ihub/internal/wall"
)

func TestClipboardWriteAndPasteOriginGuard(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	clipStore := clipboard.NewStore(paths)
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()
	h := NewHandler(Dependencies{
		Mode:      "test",
		Paths:     paths,
		Wall:      wall.NewStore(paths),
		Capsules:  capsule.NewStore(paths.CapsulesDir),
		Clipboard: clipStore,
		Plugins:   plugMgr,
	})

	// Plugin origin cannot call host clipboard write-and-paste directly.
	cross := httptest.NewRequest(http.MethodPost, "/api/clipboard/write-and-paste", strings.NewReader(`{"text":"evil"}`))
	cross.Host = "127.0.0.1:8790"
	cross.Header.Set("Origin", "http://evil.plugins.localhost:8790")
	crossRec := httptest.NewRecorder()
	h.ServeHTTP(crossRec, cross)
	if crossRec.Code != http.StatusForbidden {
		t.Fatalf("plugin origin must be rejected with 403, got %d", crossRec.Code)
	}

	// Same-origin host page request succeeds (in server tests native write returns code copied_web).
	same := httptest.NewRequest(http.MethodPost, "/api/clipboard/write-and-paste", strings.NewReader(`{"text":"hello quick panel","auto_paste":true}`))
	same.Host = "127.0.0.1:8790"
	same.Header.Set("Origin", "http://127.0.0.1:8790")
	same.Header.Set("Content-Type", "application/json")
	sameRec := httptest.NewRecorder()
	h.ServeHTTP(sameRec, same)
	if sameRec.Code != http.StatusOK {
		t.Fatalf("same-origin request failed: %d %s", sameRec.Code, sameRec.Body.String())
	}
	var body struct {
		OK   bool   `json:"ok"`
		Code string `json:"code"`
	}
	if err := json.Unmarshal(sameRec.Body.Bytes(), &body); err != nil || !body.OK {
		t.Fatalf("unexpected write-and-paste response: %s", sameRec.Body.String())
	}
	if items := clipStore.List(clipboard.Query{Text: "hello quick panel"}); len(items) == 0 {
		t.Fatal("pasted text was not recorded into the clipboard store")
	}

	empty := httptest.NewRequest(http.MethodPost, "/api/clipboard/write-and-paste", strings.NewReader(`{"text":"  "}`))
	empty.Host = "127.0.0.1:8790"
	empty.Header.Set("Origin", "http://127.0.0.1:8790")
	emptyRec := httptest.NewRecorder()
	h.ServeHTTP(emptyRec, empty)
	if emptyRec.Code != http.StatusBadRequest {
		t.Fatalf("blank text must return 400, got %d", emptyRec.Code)
	}
}
