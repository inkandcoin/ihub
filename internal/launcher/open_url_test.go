package launcher

import (
	"strings"
	"testing"
)

func TestBuildReuseAppleScriptEscapingAndModes(t *testing.T) {
	browsers := []browserScriptSpec{{appName: "Google Chrome", kind: "chromium"}, {appName: "Safari", kind: "safari"}}
	s := buildReuseAppleScript(`http://music.ihub.localhost:8790/`, false, browsers)
	if strings.Contains(s, `set matchWB to true`) {
		t.Fatal("matchWB should be false for standalone exact reuse")
	}
	if strings.Contains(s, "Microsoft Edge") {
		t.Fatal("uninstalled browser must not appear in script")
	}
	if !strings.Contains(s, `set targetURL to "http://music.ihub.localhost:8790/"`) {
		t.Fatalf("target URL missing: %s", s)
	}
	w := buildReuseAppleScript(`http://127.0.0.1:8790/?tool=music`, true, browsers)
	if !strings.Contains(w, `set matchWB to true`) || !strings.Contains(w, `set wbOrigin to "http://127.0.0.1:8790"`) {
		t.Fatalf("workbench reuse config missing: %s", w)
	}
	h := buildReuseAppleScript(`http://127.0.0.1:8790/a"b`, true, browsers)
	if strings.Contains(h, `a"b`) {
		t.Fatalf("unescaped quote in AppleScript string: %s", h)
	}
}
