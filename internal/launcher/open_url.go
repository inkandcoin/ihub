package launcher

import (
	"context"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// OpenExternalURL opens a URL in the system default browser / handler (never in a WebView).
func OpenExternalURL(target string) {
	go func() {
		var cmd *exec.Cmd
		switch runtime.GOOS {
		case "darwin":
			cmd = exec.Command("open", target)
		case "windows":
			cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", target)
		default:
			cmd = exec.Command("xdg-open", target)
		}
		if err := cmd.Run(); err != nil {
			log.Printf("[ihub] open external URL %q: %v", target, err)
		}
	}()
}

type browserScriptSpec struct {
	appName string
	bundle  string
	kind    string // "chromium" or "safari"
}

var macBrowserCandidates = []browserScriptSpec{
	{appName: "Google Chrome", bundle: "Google Chrome.app", kind: "chromium"},
	{appName: "Brave Browser", bundle: "Brave Browser.app", kind: "chromium"},
	{appName: "Microsoft Edge", bundle: "Microsoft Edge.app", kind: "chromium"},
	{appName: "Chromium", bundle: "Chromium.app", kind: "chromium"},
	{appName: "Safari", bundle: "Safari.app", kind: "safari"},
}

// installedBrowserSpecs returns only browsers installed on this Mac, because AppleScript fails to
// compile `tell application` blocks for uninstalled apps (their dictionaries cannot be loaded).
func installedBrowserSpecs() []browserScriptSpec {
	home, _ := os.UserHomeDir()
	out := []browserScriptSpec{}
	for _, spec := range macBrowserCandidates {
		_, errSys := os.Stat(filepath.Join("/Applications", spec.bundle))
		_, errUser := os.Stat(filepath.Join(home, "Applications", spec.bundle))
		if errSys == nil || errUser == nil {
			out = append(out, spec)
		}
	}
	return out
}

func escapeAppleScriptString(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}

// buildReuseAppleScript locates an existing tab in running browsers and focuses it without reloading.
// For exact URL matches (standalone pages) it never touches the tab URL; for workbench matches
// (matchWorkbench=true) an existing workbench root tab on the same origin is navigated to targetURL.
// Returns "reused" on activation; "not-found" otherwise so caller falls back to system `open`.
func buildReuseAppleScript(targetURL string, matchWorkbench bool, browsers []browserScriptSpec) string {
	origin := ""
	if u, err := url.Parse(targetURL); err == nil && u.Scheme != "" && u.Host != "" {
		origin = u.Scheme + "://" + u.Host
	}
	escTarget := escapeAppleScriptString(targetURL)
	escOrigin := escapeAppleScriptString(origin)
	matchWB := "false"
	if matchWorkbench && origin != "" {
		matchWB = "true"
	}

	var b strings.Builder
	b.WriteString(`set targetURL to "` + escTarget + `"` + "\n")
	b.WriteString(`set wbOrigin to "` + escOrigin + `"` + "\n")
	b.WriteString(`set matchWB to ` + matchWB + "\n")

	for _, spec := range browsers {
		b.WriteString(`tell application "` + escapeAppleScriptString(spec.appName) + `"` + "\n")
		b.WriteString("  if it is running then\n")
		b.WriteString("    repeat with w from 1 to count of windows\n")
		b.WriteString("      set tIdx to 0\n")
		b.WriteString("      repeat with t from 1 to count of tabs of window w\n")
		b.WriteString("        if (URL of tab t of window w) is targetURL then\n")
		b.WriteString("          set tIdx to t\n")
		b.WriteString("          exit repeat\n")
		b.WriteString("        end if\n")
		b.WriteString("      end repeat\n")
		b.WriteString("      if tIdx is 0 and matchWB then\n")
		b.WriteString("        repeat with t from 1 to count of tabs of window w\n")
		b.WriteString("          set u to (URL of tab t of window w) as text\n")
		b.WriteString(`          set isWB to false` + "\n")
		b.WriteString(`          if u is (wbOrigin & "/") then set isWB to true` + "\n")
		b.WriteString(`          if u starts with (wbOrigin & "/?tool=") then set isWB to true` + "\n")
		b.WriteString("          if isWB then\n")
		b.WriteString("            set URL of tab t of window w to targetURL\n")
		b.WriteString("            set tIdx to t\n")
		b.WriteString("            exit repeat\n")
		b.WriteString("          end if\n")
		b.WriteString("        end repeat\n")
		b.WriteString("      end if\n")
		b.WriteString("      if tIdx is not 0 then\n")
		if spec.kind == "safari" {
			b.WriteString("        set current tab of window w to tab tIdx of window w\n")
		} else {
			b.WriteString("        set active tab index of window w to tIdx\n")
		}
		b.WriteString("        set index of window w to 1\n")
		b.WriteString("        activate\n")
		b.WriteString(`        return "reused"` + "\n")
		b.WriteString("      end if\n")
		b.WriteString("    end repeat\n")
		b.WriteString("  end if\n")
		b.WriteString("end tell\n")
	}
	b.WriteString(`return "not-found"` + "\n")
	return b.String()
}

// OpenOrFocusURL opens target or focuses an already-open tab for it without reloading.
// Returns whether an existing tab was focused; falls back to OpenExternalURL otherwise.
func OpenOrFocusURL(target string, matchWorkbench bool) bool {
	if runtime.GOOS != "darwin" {
		OpenExternalURL(target)
		return false
	}
	script := buildReuseAppleScript(target, matchWorkbench, installedBrowserSpecs())
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "osascript", "-e", script).CombinedOutput()
	if err == nil && strings.Contains(string(out), "reused") {
		return true
	}
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			log.Printf("[ihub] tab reuse fallback (%s)", firstLine(msg))
		}
	}
	OpenExternalURL(target)
	return false
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}
