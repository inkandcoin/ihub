//go:build !server

package launcher

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

//go:embed tray-template.png
var trayTemplateIcon []byte

// DesktopCallbacks returns window lifecycle callbacks bound to the running Wails app.
type DesktopCallbacks struct {
	BaseURL              string
	OpenWall             func()
	CloseWall            func()
	OpenWidget           func()
	OpenPopout           func(PopoutOptions)
	SetPopoutPinned      func(targetURL string, alwaysOnTop bool) bool
	ClosePopout          func(targetURL string) bool
	OpenLauncher         func()
	HideLauncher         func()
	SetLauncherPinned    func(bool)
	SetWidgetAlwaysOnTop func(bool)
	ReloadShortcuts      func(map[string]string)
	RefreshTrayStatus    func()
}

// RunDesktop starts the zero-cgo Wails v3 hybrid desktop app (Scheme A):
//   - Resident layer (0 WebView): SystemTray + GlobalShortcut + local net/http server (~26-36 MiB)
//   - Launcher NSPanel WebView: hides on Esc/blur for 0ms repeat open, auto-destroys after idle TTL
//   - Wall WebView: created on demand, destroyed immediately on close
func RunDesktop(cfg config.Config, locale string, buildHandler func(cb DesktopCallbacks) http.Handler) error {
	ln, err := listenLocalWithFallback(cfg.Server.Host, cfg.Server.Port)
	if err != nil {
		return err
	}
	baseURL := "http://" + ln.Addr().String()

	var (
		mu                   sync.Mutex
		app                  *application.App
		tray                 *application.SystemTray
		widgetWin            *application.WebviewWindow
		popoutWins           = map[string]*application.WebviewWindow{}
		popoutStateKeys      = map[string]string{}
		popoutPinnedState    = map[string]bool{}
		aotItem              *application.MenuItem
		launcherWin          *application.WebviewWindow
		idleTimer            *time.Timer
		defaultIdleThreshold = time.Duration(cfg.Launcher.IdleDestroySeconds) * time.Second
		launcherPinned       bool
		registeredShortcuts  = map[string]string{}
		mainHotkey           string
		trayRefreshCh        = make(chan struct{}, 1)
	)
	if defaultIdleThreshold <= 0 {
		defaultIdleThreshold = 1800 * time.Second
	}

	// Read the configured idle TTL on schedule so edits via /api/settings apply
	// immediately without restarting the desktop app.
	currentIdleThreshold := func() time.Duration {
		cfgPath := filepath.Join(config.ResolveRoot(), "ihub.yaml")
		if latest, _, err := config.LoadFrom(cfgPath); err == nil && latest.Launcher.IdleDestroySeconds > 0 {
			return time.Duration(latest.Launcher.IdleDestroySeconds) * time.Second
		}
		return defaultIdleThreshold
	}

	cancelIdleTimerLocked := func() {
		if idleTimer != nil {
			idleTimer.Stop()
			idleTimer = nil
		}
	}

	scheduleLauncherDestroyLocked := func() {
		cancelIdleTimerLocked()
		idleTimer = time.AfterFunc(currentIdleThreshold(), func() {
			mu.Lock()
			w := launcherWin
			if w == nil || w.IsVisible() {
				mu.Unlock()
				return
			}
			launcherWin = nil
			launcherPinned = false
			idleTimer = nil
			mu.Unlock()
			w.Close()
			runtime.GC()
		})
	}

	var openBrowserWall func()
	var openOrFocusWidget func()
	var closeWidget func()
	var toggleLauncher func()
	var hideLauncher func()
	var setWidgetAlwaysOnTop func(bool)

	stateFile := filepath.Join(config.ResolveRoot(), "state", "widget-window.json")
	widgetState := loadWidgetState(stateFile)
	boundsSeq := 0

	openBrowserWall = func() {
		OpenExternalURL(baseURL + "/")
	}

	persistBoundsDebounced := func(w *application.WebviewWindow) {
		mu.Lock()
		boundsSeq++
		seq := boundsSeq
		mu.Unlock()
		time.AfterFunc(350*time.Millisecond, func() {
			b := w.Bounds()
			if b.Width < 200 || b.Height < 200 {
				return
			}
			mu.Lock()
			if widgetWin != w || boundsSeq != seq {
				mu.Unlock()
				return
			}
			widgetState.X, widgetState.Y = b.X, b.Y
			widgetState.Width, widgetState.Height = b.Width, b.Height
			widgetState.HasPosition = true
			st := widgetState
			mu.Unlock()
			_ = saveWidgetState(stateFile, st)
		})
	}

	openOrFocusWidget = func() {
		mu.Lock()
		if widgetWin != nil {
			w := widgetWin
			mu.Unlock()
			w.Show()
			w.Focus()
			return
		}
		if app == nil {
			mu.Unlock()
			return
		}
		r := placeWidgetRect(widgetState, widgetWorkAreas())
		title := cfg.Wall.Title
		if title == "" {
			title = "ihub"
		}
		w := app.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:            "widget-wall",
			Title:           title + " · 浮窗",
			Width:           r.Width,
			Height:          r.Height,
			X:               r.X,
			Y:               r.Y,
			InitialPosition: application.WindowXY,
			MinWidth:        380,
			MinHeight:       320,
			AlwaysOnTop:     widgetState.AlwaysOnTop,
			URL:             baseURL + "/?widget=1",
		})
		widgetWin = w
		mu.Unlock()

		// Apply exact outer frame bounds: NewWithOptions sizes contentRect, whereas Bounds()
		// reports frame size; SetBounds uses setFrame and round-trips without titlebar drift.
		w.SetBounds(application.Rect{X: r.X, Y: r.Y, Width: r.Width, Height: r.Height})

		w.OnWindowEvent(events.Common.WindowDidMove, func(*application.WindowEvent) {
			persistBoundsDebounced(w)
		})
		w.OnWindowEvent(events.Common.WindowDidResize, func(*application.WindowEvent) {
			persistBoundsDebounced(w)
		})
		w.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
			mu.Lock()
			if widgetWin == w {
				widgetWin = nil
			}
			mu.Unlock()
			go func() {
				time.Sleep(300 * time.Millisecond)
				runtime.GC()
			}()
		})
	}

	closeWidget = func() {
		mu.Lock()
		w := widgetWin
		widgetWin = nil
		mu.Unlock()
		if w != nil {
			b := w.Bounds()
			if b.Width >= 200 && b.Height >= 200 {
				mu.Lock()
				widgetState.X, widgetState.Y = b.X, b.Y
				widgetState.Width, widgetState.Height = b.Width, b.Height
				widgetState.HasPosition = true
				st := widgetState
				mu.Unlock()
				_ = saveWidgetState(stateFile, st)
			}
			w.Close()
			go func() {
				time.Sleep(300 * time.Millisecond)
				runtime.GC()
			}()
		}
	}

	showLauncherWithTarget := func(directTool string) {
		mu.Lock()
		if launcherWin != nil {
			w := launcherWin
			cancelIdleTimerLocked()
			mu.Unlock()
			if !w.IsVisible() {
				w.Show()
			}
			w.Focus()
			if directTool != "" {
				if encoded, err := json.Marshal(directTool); err == nil {
					w.ExecJS(fmt.Sprintf("window.dispatchEvent(new CustomEvent('ihub:open-tool',{detail:{tool:%s}}))", string(encoded)))
				}
			}
			return
		}
		if app == nil {
			mu.Unlock()
			return
		}
		cancelIdleTimerLocked()
		launcherPinned = false
		launcherURL := baseURL + "/?view=launcher"
		if directTool != "" {
			launcherURL += "&stage=" + url.QueryEscape(directTool)
		}
		// Blur hiding is handled by our own listener so pin can suspend it dynamically.
		// Start Hidden and reveal on WebViewDidFinishNavigation (with a safety timer) so
		// cold starts never flash an empty translucent rectangle while WebKit boots.
		w := app.Window.NewWithOptions(application.WebviewWindowOptions{
			Name:            "launcher",
			Title:           "ihub Launcher",
			Width:           680,
			Height:          460,
			Hidden:          true,
			Frameless:       true,
			AlwaysOnTop:     true,
			HideOnFocusLost: false,
			// Esc is handled hierarchically in launcher JS (stage vs search vs hide).
			// Native keybinding runs in AppKit before DOM dispatch and would close
			// the whole panel even when Esc is pressed inside a plugin iframe.
			HideOnEscape: false,
			URL:             launcherURL,
			BackgroundType:  application.BackgroundTypeTranslucent,
			Mac: application.MacWindow{
				Backdrop:    application.MacBackdropTranslucent,
				WindowClass: application.MacWindowClassPanel,
				PanelPreferences: application.MacPanelPreferences{
					FloatingPanel:          true,
					NonActivating:          true,
					BecomesKeyOnlyIfNeeded: false,
				},
				CollectionBehavior: application.MacWindowCollectionBehaviorCanJoinAllSpaces |
					application.MacWindowCollectionBehaviorFullScreenAuxiliary,
			},
		})
		launcherWin = w
		mu.Unlock()

		var revealOnce sync.Once
		var timerMu sync.Mutex
		var fallbackTimer *time.Timer
		reveal := func() {
			revealOnce.Do(func() {
				timerMu.Lock()
				if fallbackTimer != nil {
					fallbackTimer.Stop()
				}
				timerMu.Unlock()
				mu.Lock()
				stillCurrent := launcherWin == w
				mu.Unlock()
				if !stillCurrent {
					return
				}
				w.Show()
				w.Focus()
			})
		}
		timerMu.Lock()
		fallbackTimer = time.AfterFunc(350*time.Millisecond, reveal)
		timerMu.Unlock()
		w.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, func(*application.WindowEvent) {
			reveal()
		})

		w.OnWindowEvent(events.Common.WindowLostFocus, func(*application.WindowEvent) {
			mu.Lock()
			pinned := launcherPinned
			mu.Unlock()
			if !pinned {
				w.Hide()
			}
		})
		// Fallback for non-activating panel app-level deactivation (only active for this window instance).
		cancelResignActive := app.Event.OnApplicationEvent(events.Mac.ApplicationWillResignActive, func(*application.ApplicationEvent) {
			mu.Lock()
			pinned := launcherPinned
			stillCurrent := launcherWin == w
			mu.Unlock()
			if !pinned && stillCurrent {
				w.Hide()
			}
		})
		w.OnWindowEvent(events.Common.WindowHide, func(*application.WindowEvent) {
			mu.Lock()
			if launcherWin == w {
				scheduleLauncherDestroyLocked()
			}
			mu.Unlock()
		})
		w.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
			if cancelResignActive != nil {
				cancelResignActive()
			}
			mu.Lock()
			if launcherWin == w {
				launcherWin = nil
				launcherPinned = false
				cancelIdleTimerLocked()
			}
			mu.Unlock()
			go func() {
				time.Sleep(300 * time.Millisecond)
				runtime.GC()
			}()
		})
	}

	hideLauncher = func() {
		mu.Lock()
		w := launcherWin
		if w == nil {
			mu.Unlock()
			return
		}
		scheduleLauncherDestroyLocked()
		mu.Unlock()
		w.Hide()
	}

	showLauncher := func() {
		showLauncherWithTarget("")
	}

	openPopoutWindow := func(rawOpts PopoutOptions) {
		opts := NormalizePopoutOptions(rawOpts)
		targetURL := opts.URL
		if targetURL == "" {
			return
		}
		mu.Lock()
		if existing, ok := popoutWins[targetURL]; ok && existing != nil {
			mu.Unlock()
			existing.Show()
			existing.Focus()
			return
		}
		if app == nil {
			mu.Unlock()
			return
		}
		winTitle := opts.Title
		if winTitle == "" {
			winTitle = "ihub"
		}
		width := opts.Width
		height := opts.Height
		alwaysOnTop := opts.AlwaysOnTop == nil || *opts.AlwaysOnTop
		initPos := application.WindowCentered
		posX, posY := 0, 0

		paths := config.ResolvePathsFrom(config.ResolveRoot())
		if opts.StateKey != "" {
			if saved, ok := LoadPopoutGeometry(paths, opts.StateKey); ok {
				if saved.Width >= opts.MinWidth && saved.Width <= 1600 {
					width = saved.Width
				}
				if saved.Height >= opts.MinHeight && saved.Height <= 1200 {
					height = saved.Height
				}
				alwaysOnTop = saved.AlwaysOnTop
				if saved.HasPos {
					initPos = application.WindowXY
					posX = saved.X
					posY = saved.Y
				}
			}
		}

		idx := len(popoutWins) + 1
		winOpts := application.WebviewWindowOptions{
			Name:            fmt.Sprintf("popout-%d-%d", time.Now().UnixNano(), idx),
			Title:           winTitle,
			Width:           width,
			Height:          height,
			MinWidth:        opts.MinWidth,
			MinHeight:       opts.MinHeight,
			AlwaysOnTop:     alwaysOnTop,
			Frameless:       opts.Frameless,
			InitialPosition: initPos,
			X:               posX,
			Y:               posY,
			URL:             targetURL,
		}
		if opts.Frameless {
			winOpts.Mac = application.MacWindow{
				InvisibleTitleBarHeight: 20,
			}
		}
		w := app.Window.NewWithOptions(winOpts)
		popoutWins[targetURL] = w
		if opts.StateKey != "" {
			popoutStateKeys[targetURL] = opts.StateKey
		}
		popoutPinnedState[targetURL] = alwaysOnTop
		mu.Unlock()

		w.OnWindowEvent(events.Common.WindowClosing, func(*application.WindowEvent) {
			x, y := w.Position()
			curW, curH := w.Size()
			mu.Lock()
			stateKey := popoutStateKeys[targetURL]
			pinned := popoutPinnedState[targetURL]
			if popoutWins[targetURL] == w {
				delete(popoutWins, targetURL)
				delete(popoutStateKeys, targetURL)
				delete(popoutPinnedState, targetURL)
			}
			mu.Unlock()
			if stateKey != "" && curW >= 160 && curH >= 140 {
				_ = SavePopoutGeometry(paths, stateKey, PopoutGeometry{
					X:           x,
					Y:           y,
					Width:       curW,
					Height:      curH,
					AlwaysOnTop: pinned,
					HasPos:      true,
				})
			}
			go func() {
				time.Sleep(300 * time.Millisecond)
				runtime.GC()
			}()
		})
	}

	setPopoutPinned := func(targetURL string, alwaysOnTop bool) bool {
		targetURL = strings.TrimSpace(targetURL)
		if targetURL == "" {
			return false
		}
		mu.Lock()
		w := popoutWins[targetURL]
		stateKey := popoutStateKeys[targetURL]
		if w != nil {
			popoutPinnedState[targetURL] = alwaysOnTop
		}
		mu.Unlock()
		if w == nil {
			return false
		}
		w.SetAlwaysOnTop(alwaysOnTop)
		if stateKey != "" {
			x, y := w.Position()
			curW, curH := w.Size()
			paths := config.ResolvePathsFrom(config.ResolveRoot())
			_ = SavePopoutGeometry(paths, stateKey, PopoutGeometry{
				X:           x,
				Y:           y,
				Width:       curW,
				Height:      curH,
				AlwaysOnTop: alwaysOnTop,
				HasPos:      true,
			})
		}
		return true
	}

	closePopoutWindow := func(targetURL string) bool {
		targetURL = strings.TrimSpace(targetURL)
		if targetURL == "" {
			return false
		}
		mu.Lock()
		w := popoutWins[targetURL]
		mu.Unlock()
		if w == nil {
			return false
		}
		w.Close()
		return true
	}

	reloadShortcuts := func(next map[string]string) {
		mu.Lock()
		if app == nil {
			mu.Unlock()
			return
		}
		for accel := range registeredShortcuts {
			if accel != mainHotkey {
				_ = app.GlobalShortcut.Unregister(accel)
			}
		}
		registeredShortcuts = map[string]string{}
		for rawAccel, rawTool := range next {
			accel := strings.TrimSpace(rawAccel)
			toolID := strings.TrimSpace(rawTool)
			if accel == "" || toolID == "" || accel == mainHotkey {
				continue
			}
			target := toolID
			if err := app.GlobalShortcut.Register(accel, func() {
				showLauncherWithTarget(target)
			}); err != nil {
				log.Printf("[ihub] failed to register direct shortcut %q -> %q: %v", accel, target, err)
				continue
			}
			registeredShortcuts[accel] = target
		}
		mu.Unlock()
	}

	triggerTrayRefresh := func() {
		select {
		case trayRefreshCh <- struct{}{}:
		default:
		}
	}

	toggleLauncher = func() {
		mu.Lock()
		if launcherWin != nil {
			w := launcherWin
			if w.IsVisible() {
				scheduleLauncherDestroyLocked()
				mu.Unlock()
				w.Hide()
				return
			}
		}
		mu.Unlock()
		showLauncher()
	}

	setWidgetAlwaysOnTop = func(next bool) {
		mu.Lock()
		widgetState.AlwaysOnTop = next
		st := widgetState
		w := widgetWin
		mu.Unlock()
		_ = saveWidgetState(stateFile, st)
		mu.Lock()
		if aotItem != nil {
			aotItem.SetChecked(next)
		}
		mu.Unlock()
		if w != nil {
			w.SetAlwaysOnTop(next)
		}
	}

	handler := buildHandler(DesktopCallbacks{
		BaseURL:      baseURL,
		OpenWall:     openBrowserWall,
		CloseWall:    closeWidget,
		OpenWidget:   openOrFocusWidget,
		OpenPopout:      openPopoutWindow,
		SetPopoutPinned: setPopoutPinned,
		ClosePopout:     closePopoutWindow,
		OpenLauncher: showLauncher,
		HideLauncher: hideLauncher,
		SetLauncherPinned: func(pinned bool) {
			mu.Lock()
			launcherPinned = pinned
			mu.Unlock()
		},
		SetWidgetAlwaysOnTop: setWidgetAlwaysOnTop,
		ReloadShortcuts:      reloadShortcuts,
		RefreshTrayStatus:    triggerTrayRefresh,
	})

	go func() {
		log.Printf("[ihub] HTTP API & Web listening on %s", baseURL)
		if err := http.Serve(ln, handler); err != nil {
			log.Printf("[ihub] HTTP server stopped: %v", err)
		}
	}()

	appName := cfg.AppName
	if appName == "" {
		appName = "ihub"
	}
	app = application.New(application.Options{
		Name: appName,
		Mac: application.MacOptions{
			ActivationPolicy: application.ActivationPolicyAccessory,
		},
		Assets: application.AssetOptions{
			Handler: handler,
		},
	})

	hotkey := cfg.Launcher.Hotkey
	if hotkey == "" {
		hotkey = "Option+Shift+Space"
	}
	mu.Lock()
	mainHotkey = hotkey
	mu.Unlock()

	tray = app.SystemTray.New()
	tray.SetTemplateIcon(trayTemplateIcon)
	tray.SetTooltip(appName)
	menu := app.Menu.New()
	menu.Add(i18n.T(locale, "tray.toggle_launcher", hotkey)).OnClick(func(*application.Context) {
		toggleLauncher()
	})
	menu.Add(i18n.T(locale, "tray.open_wall_browser")).OnClick(func(*application.Context) {
		openBrowserWall()
	})
	menu.Add(i18n.T(locale, "tray.open_widget_wall")).OnClick(func(*application.Context) {
		openOrFocusWidget()
	})
	mu.Lock()
	initialAOT := widgetState.AlwaysOnTop
	mu.Unlock()
	aotItem = menu.AddCheckbox(i18n.T(locale, "tray.always_on_top"), initialAOT)
	aotItem.OnClick(func(*application.Context) {
		mu.Lock()
		next := !widgetState.AlwaysOnTop
		mu.Unlock()
		setWidgetAlwaysOnTop(next)
	})
	menu.AddSeparator()
	menu.Add(i18n.T(locale, "tray.quit")).OnClick(func(*application.Context) {
		app.Quit()
	})
	tray.SetMenu(menu)
	tray.OnClick(func() {
		toggleLauncher()
	})

	if err := app.GlobalShortcut.Register(hotkey, toggleLauncher); err != nil {
		log.Printf("[ihub] failed to register global shortcut %q: %v", hotkey, err)
	}
	reloadShortcuts(cfg.Launcher.Shortcuts)

	// Zero-WebView menu bar peek: polls SWR-cached wall cells only when launcher.tray_status_cell is set.
	go func() {
		httpClient := &http.Client{Timeout: 4 * time.Second}
		updateTrayPeek := func() {
			cfgPath := filepath.Join(config.ResolveRoot(), "ihub.yaml")
			latest, _, err := config.LoadFrom(cfgPath)
			if err != nil {
				return
			}
			cellID := strings.TrimSpace(latest.Launcher.TrayStatusCell)
			if cellID == "" {
				tray.SetLabel("")
				return
			}
			resp, err := httpClient.Get(baseURL + "/api/dashboard/cells")
			if err != nil {
				return
			}
			defer resp.Body.Close()
			var payload struct {
				Cells []struct {
					ID      string `json:"id"`
					Summary string `json:"summary"`
					Title   string `json:"title"`
				} `json:"cells"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
				return
			}
			for _, c := range payload.Cells {
				if c.ID == cellID {
					txt := strings.TrimSpace(c.Summary)
					if txt == "" {
						txt = strings.TrimSpace(c.Title)
					}
					runes := []rune(txt)
					if len(runes) > 24 {
						txt = string(runes[:23]) + "…"
					}
					if txt != "" {
						tray.SetLabel(" " + txt)
					} else {
						tray.SetLabel("")
					}
					return
				}
			}
			tray.SetLabel("")
		}

		time.Sleep(1500 * time.Millisecond)
		updateTrayPeek()
		ticker := time.NewTicker(45 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				updateTrayPeek()
			case <-trayRefreshCh:
				updateTrayPeek()
			}
		}
	}()

	if cfg.Launcher.ShowOnStart {
		go func() {
			time.Sleep(150 * time.Millisecond)
			toggleLauncher()
		}()
	}

	// Pre-warm CoreAudio's component registrar cache off the hotkey critical path so
	// cold launcher WebViews do not block first paint on the system audio scan.
	go warmSystemAudioComponents()

	return app.Run()
}

// RunServer serves the unified HTTP handler directly in foreground (non-server build fallback).
func RunServer(host string, port int, handler http.Handler) error {
	addr := fmt.Sprintf("%s:%d", host, port)
	log.Printf("[ihub] headless HTTP listening on http://%s", addr)
	return http.ListenAndServe(addr, handler)
}

func listenLocalWithFallback(host string, port int) (net.Listener, error) {
	if host == "" {
		host = "127.0.0.1"
	}
	for _, p := range []int{port, port + 1, 0} {
		ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", host, p))
		if err == nil {
			return ln, nil
		}
	}
	return nil, fmt.Errorf("failed to bind local HTTP listener on %s", host)
}
