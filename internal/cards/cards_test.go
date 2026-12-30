package cards

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestLoadHomepageFormatsAndInheritance(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	linksYAML := `# my bookmarks
  - 书签栏:
      - "MakerWorld":
          - id: makerworld
            href: "https://makerworld.com.cn/zh" # inline keep
            abbr: "MW"
      - "五彩":
          - href: "https://marker.dotalk.cn/#/"
`
	servicesYAML := `
- 基础设施:
    - Proxmox:
        href: https://pve.local:8006
        description: Proxmox 管理
        ping: https://pve.local:8006
        widget:
          type: proxmox
          url: https://pve.local:8006
          username: root@pam!ihub
          password: "${PVE_TOKEN_SECRET}"
          node: beelink
    - Helix:
        description: Debian 开发机
        proxmoxNode: beelink
        proxmoxVMID: 100
`
	if err := os.WriteFile(filepath.Join(paths.Root, "links.yaml"), []byte(linksYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(paths.Root, "services.yaml"), []byte(servicesYAML), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.EnvFile, []byte("PVE_TOKEN_SECRET=supersecret\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	lcfg := Load(paths.Root, KindLinks, "zh-CN")
	if len(lcfg.Groups) != 1 || len(lcfg.Groups[0].Entries) != 2 {
		t.Fatalf("unexpected links groups: %+v", lcfg.Groups)
	}
	store := NewStore(paths)
	allCells := store.WallCells("zh-CN", true)
	linkCells := []Cell{}
	for _, c := range allCells {
		if strings.HasPrefix(c.ID, "link.group.") {
			linkCells = append(linkCells, c)
		}
	}
	if len(linkCells) != 1 {
		t.Fatalf("expected 1 link group cell (no network), got %d", len(linkCells))
	}
	// slugify("书签栏") must match the legacy hash suffix so layout IDs stay identical.
	if slugify("书签栏") != "x-bcd67984" {
		t.Fatalf("slugify mismatch: %s", slugify("书签栏"))
	}
	if linkCells[0].ID != "link.group.x-bcd67984" {
		t.Fatalf("unexpected link cell id: %s", linkCells[0].ID)
	}
	if linkCells[0].Summary != "2 个书签" || len(linkCells[0].Detail) != 2 {
		t.Fatalf("unexpected link summary/detail: %+v", linkCells[0])
	}
	if linkCells[0].Detail[0].Icon != "/api/links/favicon/makerworld" {
		t.Fatalf("unexpected favicon detail icon: %s", linkCells[0].Detail[0].Icon)
	}

	scfg := Load(filepath.Join(paths.DataDir, "services"), KindServices, "zh-CN")
	entries := FlatEntries(scfg)
	if len(entries) != 2 {
		t.Fatalf("expected 2 services, got %d", len(entries))
	}
	pve := entries[0]
	if len(pve.Widgets) != 1 || pve.Widgets[0].Type != "proxmox" {
		t.Fatalf("proxmox widget missing: %+v", pve)
	}
	if pve.Widgets[0].Headers["Authorization"] != "PVEAPIToken=root@pam!ihub=${PVE_TOKEN_SECRET}" {
		t.Fatalf("proxmox auth header unexpected: %v", pve.Widgets[0].Headers)
	}
	helix := entries[1]
	if len(helix.Widgets) != 1 || helix.Widgets[0].Type != "proxmox_vm" {
		t.Fatalf("expected inherited proxmox_vm widget: %+v", helix)
	}
	if !strings.HasSuffix(helix.Widgets[0].URL, "/api2/json/nodes/beelink/qemu/100/status/current") {
		t.Fatalf("unexpected proxmox_vm url: %s", helix.Widgets[0].URL)
	}

	// Save merges into existing entry via yaml.Node and preserves comments.
	res, err := store.Save(KindLinks, map[string]any{
		"id": "makerworld", "title": "MakerWorld", "group": "书签栏", "description": "拓竹 3D 模型社区",
	})
	if err != nil || res["replaced"] != true {
		t.Fatalf("Save failed: %v %v", res, err)
	}
	raw, _ := os.ReadFile(filepath.Join(paths.DataDir, "links", "links.yaml"))
	if _, err := os.Stat(filepath.Join(paths.Root, "links.yaml")); !os.IsNotExist(err) {
		t.Fatalf("legacy root links.yaml should have been migrated")
	}
	if !strings.Contains(string(raw), "# my bookmarks") || !strings.Contains(string(raw), "# inline keep") {
		t.Fatalf("comments lost after Save:\n%s", raw)
	}
	if !strings.Contains(string(raw), "拓竹 3D 模型社区") {
		t.Fatalf("merged field missing:\n%s", raw)
	}

	// Remove by slugified label for entry without explicit id.
	wantSlug := slugify("五彩")
	del, err := store.Remove(KindLinks, wantSlug)
	if err != nil || del["removed"] != true {
		t.Fatalf("Remove failed: %v %v", del, err)
	}
	after := Load(filepath.Join(paths.DataDir, "links"), KindLinks, "zh-CN")
	if len(after.Groups[0].Entries) != 1 {
		t.Fatalf("expected 1 remaining link, got %d", len(after.Groups[0].Entries))
	}
}

func TestWidgetAndProbeAgainstLocalServer(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	mux := http.NewServeMux()
	mux.HandleFunc("/api2/json/cluster/resources", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "PVEAPIToken=user@pam!tok=secret123" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{
				{"type": "node", "node": "beelink", "cpu": 0.034, "mem": 80, "maxmem": 100},
				{"type": "qemu", "status": "running"},
				{"type": "qemu", "status": "running"},
				{"type": "lxc", "status": "stopped"},
			},
		})
	})
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	svcYAML := fmt.Sprintf(`
- 基础设施:
    - PVE:
        href: %s
        siteMonitor: %s/healthz
        widget:
          type: proxmox
          url: %s
          key: secret123
          username: user@pam!tok
`, srv.URL, srv.URL, srv.URL)
	_ = os.WriteFile(filepath.Join(paths.Root, "services.yaml"), []byte(svcYAML), 0o644)
	store := NewStore(paths)

	res, err := store.Probe("pve", "zh-CN")
	if err != nil || res["ok"] != true {
		t.Fatalf("probe failed: %v %v", res, err)
	}
	rmap := res["result"].(map[string]any)
	if rmap["status"] != "ok" {
		t.Fatalf("expected ok status, got %+v", rmap)
	}
	blocks := rmap["blocks"].([]Block)
	if len(blocks) != 4 || blocks[0].Value != "2 / 2" || blocks[1].Value != "0 / 1" || blocks[2].Value != "3%" || blocks[3].Value != "80%" {
		t.Fatalf("unexpected proxmox blocks: %+v", blocks)
	}
}

func TestSavePreservesWidgetCredentials(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	paths := config.ResolvePathsFrom(t.TempDir())
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	initial := `
- 基础设施:
    - Proxmox:
        href: https://pve.local:8006
        widget:
          type: proxmox
          url: https://pve.local:8006
          username: "${PROXMOX_USER}"
          password: "${PROXMOX_PASS}"
          node: beelink
`
	_ = os.WriteFile(filepath.Join(paths.Root, "services.yaml"), []byte(initial), 0o644)
	store := NewStore(paths)
	_, err := store.Save(KindServices, map[string]any{
		"id": "proxmox", "title": "Proxmox 主节点", "group": "基础设施",
		"href": "https://pve.local:8006",
		"widget": map[string]any{
			"type": "proxmox", "url": "https://pve.local:8006",
			"mappings": []any{},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := Load(filepath.Join(paths.DataDir, "services"), KindServices, "zh-CN")
	card := FlatEntries(cfg)[0]
	if card.Title != "Proxmox 主节点" {
		t.Fatalf("title not updated: %s", card.Title)
	}
	if card.Widgets[0].Headers["Authorization"] != "PVEAPIToken=${PROXMOX_USER}=${PROXMOX_PASS}" {
		t.Fatalf("widget credentials lost after panel save: %+v", card.Widgets[0].Headers)
	}
	if card.Widgets[0].Node != "beelink" {
		t.Fatalf("widget node lost: %q", card.Widgets[0].Node)
	}
}
