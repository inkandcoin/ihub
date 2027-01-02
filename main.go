package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/internal/launcher"
	"github.com/inkandcoin/ihub/internal/plugin"
	plugkit "github.com/inkandcoin/ihub/internal/plugkit"
	"github.com/inkandcoin/ihub/internal/server"
	"github.com/inkandcoin/ihub/internal/wall"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	paths := config.ResolvePaths()
	cfg, _, err := config.LoadFrom(paths.ConfigFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error loading config: %v\n", err)
		return 1
	}
	locale := i18n.ResolveLocale("", cfg.Locale)

	// Default (no subcommand): launch desktop hybrid runtime (or Wails Server Build in -tags server).
	if len(args) == 0 {
		return runDesktop(paths, cfg, locale)
	}

	switch args[0] {
	case "__plugin-serve":
		// Internal subprocess entrypoint for plugins switched to `process` runtime mode.
		if len(args) < 2 {
			return 2
		}
		h, ok := plugin.NewBuiltinHandler(paths, args[1])
		if !ok {
			fmt.Fprintf(os.Stderr, "unknown built-in plugin %q\n", args[1])
			return 2
		}
		if err := plugkit.Run(args[1], h); err != nil {
			fmt.Fprintf(os.Stderr, "plugin serve %q: %v\n", args[1], err)
			return 1
		}
		return 0
	case "-h", "--help", "help":
		printUsage()
		return 0
	case "-v", "--version", "version":
		fmt.Printf("ihub %s\n", config.Version)
		return 0
	case "serve":
		return runServe(paths, cfg, args[1:])
	case "health":
		return runHealth(paths, locale, args[1:])
	case "wall":
		return runWall(paths, args[1:])
	case "capsule":
		return runCapsuleCmd(paths, locale, args[1:])
	case "capsules":
		if len(args) > 1 && args[1] == "new" {
			return runCapsuleNew(paths, locale, args[2:])
		}
		return runCapsules(paths, locale, args[1:])
	case "commands":
		return runCommands(paths, locale, args[1:])
	case "clipboard", "cb":
		return runClipboard(paths, locale, args[1:])
	case "plugin":
		return runPlugin(paths, cfg, locale, args[1:])
	case "auth":
		return runAuth(paths, cfg, locale, args[1:])
	default:
		return runPluginCLI(paths, cfg, locale, args)
	}
}

func runAuth(paths config.Paths, cfg config.Config, locale string, args []string) int {
	if len(args) == 0 || args[0] == "token" {
		tok, err := server.EnsureManagementToken(paths)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if i18n.NormalizeLocale(locale) == i18n.LocaleZhCN {
			fmt.Printf("管理令牌：%s\n用法：请求管理接口时携带请求头 X-IHub-Management-Token: <令牌>\n", tok)
		} else {
			fmt.Printf("Management token: %s\nUsage: send header X-IHub-Management-Token: <token> on management requests\n", tok)
		}
		return 0
	}
	if args[0] == "pair" {
		fs := flag.NewFlagSet("auth pair", flag.ContinueOnError)
		port := fs.Int("port", cfg.Server.Port, "listening port")
		asJSON := fs.Bool("json", false, "output JSON")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		tok, err := server.EnsureManagementToken(paths)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		p := *port
		if p <= 0 {
			p = config.DefaultPort
		}
		urls := localPairingURLs(p)
		if *asJSON {
			printJSON(map[string]any{
				"ok":        true,
				"token":     tok,
				"pair_urls": urls,
				"header":    "X-IHub-Management-Token",
			})
			return 0
		}
		zh := i18n.NormalizeLocale(locale) == i18n.LocaleZhCN
		if zh {
			fmt.Println("远程设备（手机 / iPad / 局域网浏览器）配对指引：")
			fmt.Println("1. 确认 ihub 正在监听局域网地址（例如：ihub serve --host 0.0.0.0）")
			fmt.Println("2. 在远程浏览器打开以下配对页面（可添加到主屏幕作为 PWA 使用）：")
			for _, u := range urls {
				fmt.Printf("   %s\n", u)
			}
			fmt.Printf("3. 在弹出的配对框中粘贴管理令牌（切勿放入 URL 参数）：\n   %s\n", tok)
		} else {
			fmt.Println("Remote device pairing (phone / iPad / LAN browser):")
			fmt.Println("1. Ensure ihub is reachable on your LAN (e.g. `ihub serve --host 0.0.0.0`).")
			fmt.Println("2. Open one of these pairing URLs on the remote device (can be added to Home Screen as a PWA):")
			for _, u := range urls {
				fmt.Printf("   %s\n", u)
			}
			fmt.Printf("3. Paste this management token into the pairing prompt (never pass it in a URL):\n   %s\n", tok)
		}
		return 0
	}
	if i18n.NormalizeLocale(locale) == i18n.LocaleZhCN {
		fmt.Fprintf(os.Stderr, "未知 auth 子命令 %q（支持：token | pair）\n", args[0])
	} else {
		fmt.Fprintf(os.Stderr, "unknown auth subcommand %q (supported: token | pair)\n", args[0])
	}
	return 2
}

func localPairingURLs(port int) []string {
	var out []string
	ifaces, err := net.Interfaces()
	if err == nil {
		for _, iface := range ifaces {
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, err := iface.Addrs()
			if err != nil {
				continue
			}
			for _, addr := range addrs {
				ipNet, ok := addr.(*net.IPNet)
				if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() {
					continue
				}
				if v4 := ipNet.IP.To4(); v4 != nil {
					out = append(out, fmt.Sprintf("http://%s:%d/?pair=1", v4.String(), port))
				}
			}
		}
	}
	if len(out) == 0 {
		out = append(out, fmt.Sprintf("http://127.0.0.1:%d/?pair=1", port))
	}
	return out
}

func runDesktop(paths config.Paths, cfg config.Config, locale string) int {
	defer server.RemoveHostDiscovery(paths)
	if err := paths.EnsureLayout(); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()
	clipStore := clipboard.NewStore(paths)
	stopClip := clipboard.StartWatcher(clipStore)
	defer stopClip()

	// Cocoa/NSApplication termination can bypass Go defers; guarantee plugin cleanup on SIGTERM/SIGINT.
	sigCtx, stopSig := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stopSig()
	go func() {
		<-sigCtx.Done()
		plugMgr.Close()
		stopClip()
		os.Exit(0)
	}()

	err := launcher.RunDesktop(cfg, locale, func(cb launcher.DesktopCallbacks) http.Handler {
		_ = server.WriteHostDiscovery(paths, cb.BaseURL)
		return server.NewHandler(server.Dependencies{
			Mode:      "desktop",
			Paths:     paths,
			Wall:      wall.NewStore(paths),
			Capsules:  capsule.NewStore(paths.CapsulesDir),
			Clipboard: clipStore,
			Plugins:   plugMgr,
			WindowHooks: server.WindowHooks{
				OpenWall:             cb.OpenWall,
				CloseWall:            cb.CloseWall,
				OpenWidget:           cb.OpenWidget,
				OpenPopout:           cb.OpenPopout,
				SetPopoutPinned:      cb.SetPopoutPinned,
				ClosePopout:          cb.ClosePopout,
				OpenLauncher:         cb.OpenLauncher,
				HideLauncher:         cb.HideLauncher,
				SetLauncherPinned:    cb.SetLauncherPinned,
				SetWidgetAlwaysOnTop: cb.SetWidgetAlwaysOnTop,
				ReloadShortcuts:      cb.ReloadShortcuts,
				RefreshTrayStatus:    cb.RefreshTrayStatus,
			},
		})
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	return 0
}

func runServe(paths config.Paths, cfg config.Config, args []string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	host := fs.String("host", cfg.Server.Host, "bind host (use 0.0.0.0 in Docker)")
	port := fs.Int("port", cfg.Server.Port, "bind port")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if err := paths.EnsureLayout(); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	plugMgr := plugin.NewManager(paths)
	defer plugMgr.Close()
	clipStore := clipboard.NewStore(paths)

	sigCtx, stopSig := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stopSig()
	go func() {
		<-sigCtx.Done()
		plugMgr.Close()
		os.Exit(0)
	}()

	handler := server.NewHandler(server.Dependencies{
		Mode:      "server",
		Paths:     paths,
		Wall:      wall.NewStore(paths),
		Capsules:  capsule.NewStore(paths.CapsulesDir),
		Clipboard: clipStore,
		Plugins:   plugMgr,
	})
	bindHost := *host
	if bindHost == "" || bindHost == "0.0.0.0" || bindHost == "::" {
		bindHost = "127.0.0.1"
	}
	_ = server.WriteHostDiscovery(paths, fmt.Sprintf("http://%s:%d", bindHost, *port))
	defer server.RemoveHostDiscovery(paths)
	if err := launcher.RunServer(*host, *port, handler); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	return 0
}

func runHealth(paths config.Paths, locale string, args []string) int {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	locFlag := fs.String("locale", "", "override locale (en | zh-CN)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	loc := i18n.ResolveLocale(*locFlag, locale)
	payload := map[string]any{
		"ok":         true,
		"version":    config.Version,
		"locale":     loc,
		"config_dir": paths.Root,
		"pid":        os.Getpid(),
	}
	if *asJSON {
		printJSON(payload)
		return 0
	}
	fmt.Println(i18n.T(loc, "cli.health.line", config.Version, loc, paths.Root))
	return 0
}

func runWall(paths config.Paths, args []string) int {
	fs := flag.NewFlagSet("wall", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	res, err := wall.NewStore(paths).Read()
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	if *asJSON {
		printJSON(res)
		return 0
	}
	fmt.Printf("theme=%s  skin=%s  packing=%s  regions=%d  folders=%d  layout_items=%d  version=%s\n",
		res.Config.Theme, res.Config.Skin, res.Config.Packing, len(res.Config.Regions), len(res.Config.Folders), len(res.Config.Layout), res.Version)
	return 0
}

func runCapsules(paths config.Paths, locale string, args []string) int {
	fs := flag.NewFlagSet("capsules", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output JSON")
	locFlag := fs.String("locale", "", "override locale")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	loc := i18n.ResolveLocale(*locFlag, locale)
	list := capsule.NewStore(paths.CapsulesDir).List()
	if *asJSON {
		printJSON(map[string]any{"ok": true, "count": len(list), "capsules": list})
		return 0
	}
	if len(list) == 0 {
		fmt.Println(i18n.T(loc, "cli.capsules.none", paths.CapsulesDir))
		return 0
	}
	for _, c := range list {
		fmt.Printf("%-20s %7d B  %s\n", c.Name, c.SizeBytes, c.URL)
	}
	return 0
}

func runClipboard(paths config.Paths, locale string, args []string) int {
	if len(args) == 0 {
		args = []string{"list"}
	}
	store := clipboard.NewStore(paths)

	switch args[0] {
	case "list", "ls":
		fs := flag.NewFlagSet("clipboard list", flag.ContinueOnError)
		q := fs.String("q", "", "search query")
		kind := fs.String("kind", "", "filter kind (text|url|color|code|image)")
		pinnedOnly := fs.Bool("pinned", false, "only show pinned items")
		limit := fs.Int("limit", 30, "max items to show")
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		items := store.List(clipboard.Query{
			Text:       *q,
			Kind:       *kind,
			PinnedOnly: *pinnedOnly,
			Limit:      *limit,
		})
		total, pinned := store.Count()
		if *asJSON {
			printJSON(map[string]any{"ok": true, "total": total, "pinned": pinned, "count": len(items), "items": items})
			return 0
		}
		if len(items) == 0 {
			fmt.Println(i18n.T(loc, "cli.clipboard.none"))
			return 0
		}
		for _, it := range items {
			pinMark := " "
			if it.Pinned {
				pinMark = "*"
			}
			app := ""
			if it.SourceApp != "" {
				app = " (" + it.SourceApp + ")"
			}
			fmt.Printf("%s #%-4d [%-5s] %s%s\n", pinMark, it.ID, it.Kind, it.Preview, app)
		}
		return 0

	case "add":
		fs := flag.NewFlagSet("clipboard add", flag.ContinueOnError)
		sourceApp := fs.String("source", "CLI", "source application name")
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub clipboard add [--source <app>] [--json] <text>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		text := strings.Join(fs.Args(), " ")
		item, err := store.Record(clipboard.NewClip{Content: text, SourceApp: *sourceApp})
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "item": item})
			return 0
		}
		fmt.Println(i18n.T(loc, "cli.clipboard.added", item.ID, item.Kind, item.Preview))
		return 0

	case "pin":
		fs := flag.NewFlagSet("clipboard pin", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub clipboard pin [--json] <id>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		id, err := strconv.ParseInt(fs.Arg(0), 10, 64)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: invalid id %q\n", fs.Arg(0))
			return 2
		}
		item, ok, err := store.TogglePin(id)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if !ok {
			fmt.Fprintln(os.Stderr, i18n.T(loc, "cli.clipboard.not_found", id))
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "item": item})
			return 0
		}
		key := "cli.clipboard.pinned"
		if !item.Pinned {
			key = "cli.clipboard.unpinned"
		}
		fmt.Println(i18n.T(loc, key, item.ID))
		return 0

	case "delete", "rm":
		fs := flag.NewFlagSet("clipboard delete", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub clipboard delete [--json] <id>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		id, err := strconv.ParseInt(fs.Arg(0), 10, 64)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: invalid id %q\n", fs.Arg(0))
			return 2
		}
		ok, err := store.Delete(id)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if !ok {
			fmt.Fprintln(os.Stderr, i18n.T(loc, "cli.clipboard.not_found", id))
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "deleted": true, "id": id})
			return 0
		}
		fmt.Println(i18n.T(loc, "cli.clipboard.deleted", id))
		return 0

	case "clear":
		fs := flag.NewFlagSet("clipboard clear", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		removed, err := store.ClearUnpinned()
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "removed": removed})
			return 0
		}
		fmt.Println(i18n.T(loc, "cli.clipboard.cleared", removed))
		return 0

	default:
		printClipboardUsage()
		return 2
	}
}

func runPlugin(paths config.Paths, cfg config.Config, locale string, args []string) int {
	if len(args) == 0 {
		printPluginUsage()
		return 2
	}
	mgr := plugin.NewManager(paths)
	defer mgr.Close()

	switch args[0] {
	case "init":
		return runPluginInit(locale, args[1:])
	case "runtime":
		pos := []string{}
		loc := locale
		for i := 1; i < len(args); i++ {
			if args[i] == "--locale" && i+1 < len(args) {
				loc = i18n.NormalizeLocale(args[i+1])
				i++
			} else {
				pos = append(pos, args[i])
			}
		}
		if len(pos) < 1 {
			printPluginUsage()
			return 2
		}
		zh := strings.HasPrefix(strings.ToLower(loc), "zh")
		mode, canLocal, ok := mgr.RuntimeInfo(pos[0])
		if !ok {
			fmt.Fprintf(os.Stderr, "plugin %q not found\n", pos[0])
			return 1
		}
		if len(pos) == 1 {
			if zh {
				fmt.Printf("插件 %q 当前运行方式：%s（可切到进程内：%t）\n", pos[0], mode, canLocal)
			} else {
				fmt.Printf("Plugin %q runtime: %s (can run in-process: %t)\n", pos[0], mode, canLocal)
			}
			return 0
		}
		if err := mgr.SetRuntimeMode(pos[0], pos[1]); err != nil {
			if zh {
				fmt.Fprintf(os.Stderr, "切换运行方式失败：%v\n", err)
			} else {
				fmt.Fprintf(os.Stderr, "failed to set runtime mode: %v\n", err)
			}
			return 1
		}
		if zh {
			fmt.Printf("已将插件 %q 的运行方式设为 %s（下次请求即生效）\n", pos[0], pos[1])
		} else {
			fmt.Printf("Plugin %q runtime set to %s (effective on next request)\n", pos[0], pos[1])
		}
		return 0
	case "list":
		fs := flag.NewFlagSet("plugin list", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		baseURL := fmt.Sprintf("http://%s:%d", cfg.Server.Host, cfg.Server.Port)
		list := mgr.List(loc, baseURL)
		if *asJSON {
			printJSON(map[string]any{"ok": true, "locale": loc, "count": len(list), "plugins": list})
			return 0
		}
		if len(list) == 0 {
			fmt.Println(i18n.T(loc, "cli.plugin.none"))
			return 0
		}
		for _, p := range list {
			state := "enabled "
			if !p.Enabled {
				state = "disabled"
			}
			linkTag := ""
			if p.Linked {
				linkTag = " (linked)"
			}
			fmt.Printf("[%s] %-16s v%-6s %-18s %-4s %s%s\n", state, p.ID, p.Version, p.Name, p.Transport, p.Description, linkTag)
		}
		return 0

	case "link":
		fs := flag.NewFlagSet("plugin link", flag.ContinueOnError)
		force := fs.Bool("force", false, "replace existing plugin with same ID")
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub plugin link [--force] [--json] <local-dir>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		mf, dest, err := mgr.Link(fs.Arg(0), *force)
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "id": mf.ID, "name": mf.Name.Resolve(loc, mf.ID), "dest": dest})
			return 0
		}
		fmt.Println(i18n.T(loc, "cli.plugin.linked", mf.ID, mf.Name.Resolve(loc, mf.ID), dest))
		return 0

	case "install":
		fs := flag.NewFlagSet("plugin install", flag.ContinueOnError)
		subdir := fs.String("subdir", "", "optional subdirectory inside repo or local path")
		force := fs.Bool("force", false, "overwrite existing plugin with same ID")
		modeFlag := fs.String("mode", "auto", "install mode: auto (release bundle first), release, or git")
		refFlag := fs.String("ref", "", "release tag or git ref (e.g. v1.0.0)")
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub plugin install [--subdir <dir>] [--mode auto|release|git] [--ref <tag>] [--force] [--json] <source>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		mf, rep, err := mgr.InstallWithOptions(plugin.InstallOptions{
			Source: fs.Arg(0), Subdir: *subdir, Force: *force, Mode: *modeFlag, Ref: *refFlag,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		msg := server.PluginInstallMessage(loc, mf, rep)
		if *asJSON {
			printJSON(map[string]any{"ok": true, "id": mf.ID, "name": mf.Name.Resolve(loc, mf.ID), "install": rep, "message": msg})
			return 0
		}
		fmt.Println(msg)
		return 0

	case "remove":
		fs := flag.NewFlagSet("plugin remove", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintln(os.Stderr, "usage: ihub plugin remove [--json] <id>")
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		removed, err := mgr.Remove(fs.Arg(0))
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "removed": removed, "id": fs.Arg(0)})
			return 0
		}
		fmt.Println(i18n.T(loc, "cli.plugin.removed", fs.Arg(0)))
		return 0

	case "enable", "disable":
		enable := args[0] == "enable"
		fs := flag.NewFlagSet("plugin "+args[0], flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() < 1 {
			fmt.Fprintf(os.Stderr, "usage: ihub plugin %s [--json] <id>\n", args[0])
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		if err := mgr.SetEnabled(fs.Arg(0), enable); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			return 1
		}
		if *asJSON {
			printJSON(map[string]any{"ok": true, "id": fs.Arg(0), "enabled": enable})
			return 0
		}
		key := "cli.plugin.enabled"
		if !enable {
			key = "cli.plugin.disabled"
		}
		fmt.Println(i18n.T(loc, key, fs.Arg(0)))
		return 0

	case "tiles":
		fs := flag.NewFlagSet("plugin tiles", flag.ContinueOnError)
		refresh := fs.Bool("refresh", false, "bypass SWR cache and fetch live")
		asJSON := fs.Bool("json", false, "output JSON")
		locFlag := fs.String("locale", "", "override locale")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		loc := i18n.ResolveLocale(*locFlag, locale)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		tiles := mgr.GetAllTiles(ctx, loc, *refresh)
		if *asJSON {
			printJSON(map[string]any{"ok": true, "locale": loc, "count": len(tiles), "tiles": tiles})
			return 0
		}
		for _, tile := range tiles {
			fmt.Printf("[%5s] %-14s %-16s %s\n", tile.Status, tile.PluginID, tile.Title, tile.Summary)
		}
		return 0

	default:
		printPluginUsage()
		return 2
	}
}

// runPluginCLI handles top-level commands contributed by plugins' manifest `cli` field.
// It executes inside an already-running ihub host when one is found (so stateful plugins such
// as rclone stay in their live process), falling back to running through a local plugin
// Manager when no host is running. Both paths share plugin.Manager's leaf parser.
func runPluginCLI(paths config.Paths, cfg config.Config, locale string, args []string) int {
	filtered := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		if args[i] == "--locale" && i+1 < len(args) {
			locale = i18n.NormalizeLocale(args[i+1])
			i++
			continue
		}
		if strings.HasPrefix(args[i], "--locale=") {
			locale = i18n.NormalizeLocale(strings.TrimPrefix(args[i], "--locale="))
			continue
		}
		filtered = append(filtered, args[i])
	}
	if len(filtered) == 0 {
		printUsage()
		return 2
	}
	loc := i18n.ResolveLocale(locale, cfg.Locale)
	command := filtered[0]
	cmdArgs := filtered[1:]

	mgr := plugin.NewManager(paths)
	mgr.SetSocketNamespace("cli-" + strconv.Itoa(os.Getpid()))
	defer mgr.Close()

	subName, rest, helpText, cliErr := mgr.PreviewCLITerminal(command, cmdArgs, loc)
	if cliErr != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", cliErr.Message)
		if cliErr.Hint != "" {
			fmt.Fprintln(os.Stderr, cliErr.Hint)
		}
		known := false
		for _, n := range mgr.CLINames(loc) {
			if strings.EqualFold(n, command) {
				known = true
				break
			}
		}
		if !known {
			fmt.Fprintln(os.Stderr)
			printUsage()
		}
		return 2
	}
	if helpText != "" {
		fmt.Print(helpText)
		return 0
	}
	if rest == nil {
		rest = []string{}
	}

	if baseURL, ok := server.DiscoverRunningHost(context.Background(), paths); ok {
		if code, handled := callRemotePluginCLI(baseURL, paths, command, subName, rest); handled {
			return code
		}
	}

	runCtx, cancel := context.WithTimeout(context.Background(), 11*time.Minute)
	defer cancel()
	res, err2 := mgr.RunCLITerminal(runCtx, command, subName, rest, loc)
	if err2 != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err2.Message)
		if err2.Hint != "" {
			fmt.Fprintln(os.Stderr, err2.Hint)
		}
		return 2
	}
	return printPluginCLITerminalResult(res)
}

// callRemotePluginCLI posts to a live host's /api/commands/run.
// handled=false means the host could not serve it (unreachable / old binary) → use local fallback.
func callRemotePluginCLI(baseURL string, paths config.Paths, command, sub string, argv []string) (int, bool) {
	body, err := json.Marshal(map[string]any{"command": command, "sub": sub, "argv": argv})
	if err != nil {
		return 0, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/commands/run", bytes.NewReader(body))
	if err != nil {
		return 0, false
	}
	req.Header.Set("Content-Type", "application/json")
	if tok, err := server.EnsureManagementToken(paths); err == nil {
		req.Header.Set("X-IHub-Management-Token", tok)
	}
	// Direct loopback client: never send local management tokens through an HTTP proxy.
	tr := &http.Transport{Proxy: nil}
	defer tr.CloseIdleConnections()
	resp, err := (&http.Client{Transport: tr, Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		return 0, false
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		var payload struct {
			Result plugin.CLIRunResult `json:"result"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
			return 0, false
		}
		return printPluginCLITerminalResult(payload.Result), true
	}
	if resp.StatusCode == http.StatusBadRequest {
		var e struct {
			Error string `json:"error"`
			Hint  string `json:"hint"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&e)
		if e.Error != "" {
			fmt.Fprintf(os.Stderr, "error: %s\n", e.Error)
			if e.Hint != "" {
				fmt.Fprintln(os.Stderr, e.Hint)
			}
			return 2, true
		}
	}
	// 401/403/404/5xx → local fallback executes directly with this terminal's user permissions.
	return 0, false
}

func printPluginCLITerminalResult(res plugin.CLIRunResult) int {
	jsonMode := false
	for _, tok := range res.Argv {
		if tok == "-j" || tok == "--json" {
			jsonMode = true
			break
		}
	}
	exitCode := res.Exit
	if exitCode == 0 && !res.OK {
		exitCode = 1
	}

	if jsonMode {
		out := strings.TrimRight(res.Text, "\n")
		if out == "" && res.Error != "" {
			raw, _ := json.Marshal(map[string]any{"ok": false, "error": res.Error, "hint": res.Hint})
			out = string(raw)
		}
		if out != "" {
			fmt.Println(out)
		}
		if exitCode != 0 {
			return exitCode
		}
		return 0
	}

	if res.OK {
		if res.Text != "" {
			fmt.Println(strings.TrimRight(res.Text, "\n"))
		}
		return exitCode
	}
	if res.Error != "" {
		fmt.Fprintf(os.Stderr, "× %s\n", res.Error)
	}
	if res.Stderr != "" {
		fmt.Fprintln(os.Stderr, strings.TrimRight(res.Stderr, "\n"))
	}
	if res.Hint != "" {
		fmt.Fprintln(os.Stderr, res.Hint)
	}
	if res.Error == "" && res.Stderr == "" && res.Text != "" {
		fmt.Fprintln(os.Stderr, strings.TrimRight(res.Text, "\n"))
	}
	return exitCode
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func printUsage() {
	fmt.Printf(`ihub %s — lightweight local-first desktop launcher, wall, capsules & plugin gateway

Usage:
  ihub                     Start desktop app (or server in -tags server build)
  ihub serve [flags]       Run headless HTTP server (--host, --port)
  ihub health [--json]     Show version, locale & config root
  ihub wall [--json]       Show information wall snapshot
  ihub capsules [--json]   List single-file HTML capsules (or: ihub capsule new <id>)
  ihub commands [--schema] List plugin CLI commands or export JSON Schema for AI agents
  ihub clipboard <subcmd>  Manage clipboard history (list | add | pin | delete | clear)
  ihub plugin <subcmd>     Manage plugins (list | init | link | install | remove | enable | disable | tiles)
  ihub auth <token|pair>   Print management token or pairing instructions for remote devices
  ihub <plugin-cmd> ...    Run a plugin's declared CLI command (e.g. ihub zdic 汉, ihub rclone list)
`, config.Version)
}

func printClipboardUsage() {
	fmt.Println(`Usage:
  ihub clipboard list [-q <query>] [--kind text|url|color|code|image] [--pinned] [--limit 30] [--json]
  ihub clipboard add [--source <app>] [--json] <text>
  ihub clipboard pin [--json] <id>
  ihub clipboard delete [--json] <id>
  ihub clipboard clear [--json]`)
}

func printPluginUsage() {
	fmt.Println(`Usage:
  ihub plugin list [--locale en|zh-CN] [--json]
  ihub plugin init [--dir <path>] [--lang go|py] <id>
  ihub plugin link [--force] <local-dir>
  ihub plugin install [--subdir <dir>] [--force] <path | owner/repo | git-url>
  ihub plugin remove <id>
  ihub plugin enable|disable <id>
  ihub plugin runtime <id> [inprocess|process]
  ihub plugin tiles [--refresh] [--locale en|zh-CN] [--json]`)
}
