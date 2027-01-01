package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"testing"
)

func TestAppIconEndpoint(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	h, _, _ := newMgmtTestHandler(t)

	get := func(rawURL string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, rawURL, nil)
		req.RemoteAddr = "127.0.0.1:53000"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	if rec := get("http://127.0.0.1:8790/api/apps/icon?path=/etc/passwd"); rec.Code != http.StatusNotFound {
		t.Fatalf("non-.app path status = %d, want 404", rec.Code)
	}

	if runtime.GOOS != "darwin" {
		if rec := get("http://127.0.0.1:8790/api/apps/icon?path=/Applications/Fake.app"); rec.Code != http.StatusNotFound {
			t.Fatalf("non-darwin status = %d, want 404", rec.Code)
		}
		return
	}

	// Create a fake .app directory that is not a real bundle -> 404 or valid icon, but
	// verify a real system bundle returns a PNG signature and icon/png content type.
	realApp := "/System/Applications/Utilities/Terminal.app"
	if _, err := os.Stat(realApp); err != nil {
		t.Skip("Terminal.app not installed")
	}
	rec := get("http://127.0.0.1:8790/api/apps/icon?path=" + realApp)
	if rec.Code != http.StatusOK {
		t.Fatalf("Terminal.app icon status = %d, body=%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type = %q, want image/png", ct)
	}
	if !bytes.HasPrefix(rec.Body.Bytes(), []byte{0x89, 'P', 'N', 'G'}) {
		t.Fatalf("response is not a PNG (first bytes: %x)", rec.Body.Bytes()[:8])
	}
}
