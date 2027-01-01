package plugin

import (
	"net/http"
	"os"
	"path/filepath"

	"github.com/inkandcoin/ihub/internal/cards"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/plugins/httpjson"
	"github.com/inkandcoin/ihub/plugins/rss"
	"github.com/inkandcoin/ihub/plugins/vitals"
)

type builtinEntry struct {
	manifest   Manifest
	newHandler func() http.Handler
	dir        string // root dir for static panel files (materialized into cache if embedded)
}

func bi(en, zh string) i18n.LocalizedText {
	return i18n.LocalizedText{Map: map[string]string{"en": en, "zh-CN": zh}}
}

// builtinSpecs builds the 5 official Go plugins that ship inside the ihub binary and can
// run either in-process or in a child process. If sharedCards is non-nil, links/services
// share one cards.Store (used inside one host Manager instance).
func builtinSpecs(paths config.Paths, sharedCards *cards.Store) map[string]builtinEntry {
	exe, _ := os.Executable()
	entry := func(id, defRT, icon string, ttl int, apiPrefixes []string, tileTitle i18n.LocalizedText, name i18n.LocalizedText, desc i18n.LocalizedText, h func() http.Handler) builtinEntry {
		var cmd []string
		if exe != "" {
			cmd = []string{exe, "__plugin-serve", id}
		}
		return builtinEntry{
			manifest: Manifest{
				ID:                 id,
				Version:            "0.1.0",
				Name:               name,
				Description:        desc,
				Icon:               icon,
				Command:            cmd,
				Transport:          "auto",
				DefaultRuntime:     defRT,
				CacheTTLSeconds:    ttl,
				IdleTimeoutSeconds: 120,
				APIPrefixes:        apiPrefixes,
				Tiles:              []TileSpec{{ID: "cells", Title: tileTitle, Path: "/tile/cells"}},
			},
			newHandler: h,
		}
	}

	out := map[string]builtinEntry{}

	// cards.Store is shared when links/services live in the host process together.
	newCardsStore := func() *cards.Store {
		if sharedCards != nil {
			return sharedCards
		}
		return cards.NewStore(paths)
	}
	linksStore := newCardsStore()
	svcStore := newCardsStore()

	out["links"] = entry(
		"links", "inprocess", "bookmark", 30,
		[]string{"/api/links"},
		bi("Bookmarks", "书签"),
		bi("Bookmarks", "书签"),
		bi("Bookmark groups, LAN/WAN links and website favicon tiles", "管理书签分组、LAN/WAN 地址与墙面书签图标"),
		func() http.Handler { return newLinksMux(linksStore) },
	)

	out["services"] = entry(
		"services", "inprocess", "server", 30,
		[]string{"/api/services"},
		bi("Services", "服务"),
		bi("Services", "服务"),
		bi("Service status probes and Proxmox/Traefik/AdGuard metric cards", "家庭服务状态探测与 Proxmox/Traefik/AdGuard 指标卡"),
		func() http.Handler { return newServicesMux(svcStore) },
	)

	httpEntry := entry(
		"httpjson", "process", "braces", 60,
		[]string{"/api/httpjson"},
		bi("JSON Cards", "JSON 卡片"),
		bi("JSON Cards", "JSON 卡片"),
		bi("Turn any JSON HTTP endpoint into wall cards with paths and format templates", "把任意 JSON 接口按路径和模板渲染成信息墙指标卡片"),
		func() http.Handler { return httpjson.NewHandler() },
	)
	// Materialize embedded panel into cache dir so standard static file serving works identically.
	panelRoot := filepath.Join(paths.CacheDir, "builtin", "httpjson")
	_ = os.MkdirAll(filepath.Join(panelRoot, "panel"), 0o755)
	_ = config.WriteFileAtomic(filepath.Join(panelRoot, "panel", "index.html"), httpjson.PanelIndexHTML, 0o644)
	httpEntry.manifest.Panel = "panel"
	httpEntry.dir = panelRoot
	out["httpjson"] = httpEntry

	out["rss"] = entry(
		"rss", "process", "rss", 120,
		[]string{"/api/rss"},
		bi("RSS feeds", "RSS 订阅"),
		bi("RSS feeds", "RSS 订阅"),
		bi("Subscribe to RSS / Atom feeds and show the latest headlines on the wall", "订阅 RSS / Atom 源，在信息墙上展示最新标题与摘要"),
		func() http.Handler { return rss.NewHandler() },
	)

	out["vitals"] = entry(
		"vitals", "process", "activity", 15,
		[]string{"/api/vitals"},
		bi("Vitals", "本机体检"),
		bi("Vitals", "本机体检"),
		bi("Local CPU, memory, disk, network, battery, processes, listening ports and Docker cards", "本机 CPU、内存、磁盘、网络、电池、进程、监听端口与 Docker 状态卡片"),
		func() http.Handler { return vitals.NewHandler() },
	)

	applyBuiltinCLIs(out)
	return out
}

func hasBuiltin(m map[string]builtinEntry, id string) bool {
	_, ok := m[id]
	return ok
}

// NewBuiltinHandler constructs a fresh in-process-capable HTTP handler for a built-in
// Go plugin (used by `ihub __plugin-serve <id>` in child-process mode).
func NewBuiltinHandler(paths config.Paths, id string) (http.Handler, bool) {
	specs := builtinSpecs(paths, nil)
	b, ok := specs[id]
	if !ok {
		return nil, false
	}
	return b.newHandler(), true
}
