package launcher

import (
	"log"
	"os/exec"
	"runtime"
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
