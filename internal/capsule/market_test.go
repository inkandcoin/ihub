package capsule

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestMarketInstallUpgradeAndFallback(t *testing.T) {
	v1HTML := []byte(`<!doctype html><meta name="ihub-capsule-storage" content="data"><title>Loom v1</title>`)
	v2HTML := []byte(`<!doctype html><meta name="ihub-capsule-storage" content="data"><title>Loom v2</title>`)
	rawHTML := []byte(`<!doctype html><meta name="ihub-capsule-storage" content="data"><title>Raw App</title>`)

	sumV1 := sha256.Sum256(v1HTML)
	sumV2 := sha256.Sum256(v2HTML)
	activeTag := "v1.0.0"

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/registry.json":
			fmt.Fprintf(w, `{"capsules":[
				{"id":"sound-loom","name":"Sound Loom","repo":"ihub-plugins/ihub-capsule-sound-loom","asset":"sound-loom.html"},
				{"id":"raw-app","name":"Raw App","repo":"ihub-plugins/ihub-capsule-raw-app","asset":"raw-app.html"}
			]}`)
		case "/repos/ihub-plugins/ihub-capsule-sound-loom/releases/latest":
			fmt.Fprintf(w, `{"tag_name":%q,"assets":[
				{"name":"sound-loom.html","browser_download_url":"%s/dl/sound-loom-%s.html"},
				{"name":"SHA256SUMS.txt","browser_download_url":"%s/dl/sums-%s.txt"}
			]}`, activeTag, srv.URL, activeTag, srv.URL, activeTag)
		case "/dl/sound-loom-v1.0.0.html":
			_, _ = w.Write(v1HTML)
		case "/dl/sums-v1.0.0.txt":
			fmt.Fprintf(w, "%s  sound-loom.html\n", hex.EncodeToString(sumV1[:]))
		case "/dl/sound-loom-v2.0.0.html":
			_, _ = w.Write(v2HTML)
		case "/dl/sums-v2.0.0.txt":
			fmt.Fprintf(w, "%s  sound-loom.html\n", hex.EncodeToString(sumV2[:]))
		case "/repos/ihub-plugins/ihub-capsule-raw-app/releases/latest":
			w.WriteHeader(http.StatusNotFound)
		case "/ihub-plugins/ihub-capsule-raw-app/main/raw-app.html":
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusOK)
				return
			}
			_, _ = w.Write(rawHTML)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	t.Setenv("IHUB_REGISTRY_URL", srv.URL+"/registry.json")
	t.Setenv("IHUB_GITHUB_API_URL", srv.URL)
	t.Setenv("IHUB_GITHUB_RAW_URL", srv.URL)

	root := t.TempDir()
	store := NewStore(filepath.Join(root, "capsules"))
	meta := NewMetaStore(filepath.Join(root, "state", "capsules.json"))
	ctx := context.Background()

	// 1. Install from GitHub Release -> directory layout sound-loom/index.html + data/ + SHA256 verified
	res1, err := InstallFromMarket(ctx, store, meta, "sound-loom", "", "")
	if err != nil {
		t.Fatalf("InstallFromMarket failed: %v", err)
	}
	if res1.Relpath != "sound-loom/index.html" || res1.Version != "v1.0.0" || !res1.ChecksumVerified || res1.Upgraded {
		t.Fatalf("unexpected install result: %+v", res1)
	}
	// Write user state into data/
	if _, err := store.SaveClientPUT("sound-loom/data/state.json", []byte(`{"preset":"rain"}`), ""); err != nil {
		t.Fatal(err)
	}

	// 2. Check update after v2.0.0 release
	activeTag = "v2.0.0"
	upd := CheckUpdate(ctx, res1.Relpath, meta.GetEntry(res1.Relpath))
	if !upd.HasUpdate || upd.LatestVersion != "v2.0.0" {
		t.Fatalf("expected update to v2.0.0, got %+v", upd)
	}

	// 3. Upgrade in place -> preserves data/state.json & updates metadata version
	res2, err := InstallFromMarket(ctx, store, meta, "sound-loom", "", "")
	if err != nil {
		t.Fatalf("upgrade failed: %v", err)
	}
	if !res2.Upgraded || res2.Version != "v2.0.0" || !res2.ChecksumVerified {
		t.Fatalf("unexpected upgrade result: %+v", res2)
	}
	gotState, _, _, err := store.Read("sound-loom/data/state.json")
	if err != nil || string(gotState) != `{"preset":"rain"}` {
		t.Fatalf("data/state.json lost on upgrade: err=%v val=%q", err, string(gotState))
	}

	// 4. Fallback to raw main branch when no GitHub Release exists
	resRaw, err := InstallFromMarket(ctx, store, meta, "raw-app", "", "")
	if err != nil {
		t.Fatalf("raw fallback install failed: %v", err)
	}
	if resRaw.Method != "raw" || resRaw.Relpath != "raw-app/index.html" {
		t.Fatalf("unexpected raw fallback result: %+v", resRaw)
	}

	// 5. Self-contained capsule remains locked even against market upgrade
	if err := os.WriteFile(filepath.Join(store.Root(), "sound-loom", "index.html"), []byte(`<meta name="ihub-capsule-storage" content="self-contained">`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallFromMarket(ctx, store, meta, "sound-loom", "", ""); !errors.Is(err, ErrSelfContainedLocked) {
		t.Fatalf("expected ErrSelfContainedLocked for self-contained market upgrade, got %v", err)
	}
}
