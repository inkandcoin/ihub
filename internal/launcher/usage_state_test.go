package launcher

import (
	"fmt"
	"testing"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestUsageStorePersistenceAndCaps(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}

	now := time.Unix(1_735_800_000, 0)
	store := NewUsageStore(paths)
	store.nowFn = func() time.Time { return now }

	if _, err := store.RecordHit("tool:rss"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	if _, err := store.RecordHit("tool:rss"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.RecordCommand("rss", "rss list"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.RecordCommand("rss", "rss items tech"); err != nil {
		t.Fatal(err)
	}
	// Duplicate moves back to front without duplicating.
	if _, err := store.RecordCommand("rss", "rss list"); err != nil {
		t.Fatal(err)
	}

	// Reload from disk to verify atomic persistence in state/launcher_usage.json.
	reloaded := NewUsageStore(paths)
	snap := reloaded.Snapshot()
	if snap.Frecency["tool:rss"].Count != 2 {
		t.Fatalf("expected count=2, got %+v", snap.Frecency["tool:rss"])
	}
	hist := snap.CommandHistory["rss"]
	if len(hist) != 2 || hist[0].Line != "rss list" || hist[1].Line != "rss items tech" {
		t.Fatalf("unexpected command history: %+v", hist)
	}

	// Verify command history cap at 20.
	for i := 0; i < 25; i++ {
		if _, err := store.RecordCommand("demo", fmt.Sprintf("demo arg-%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if got := len(store.Snapshot().CommandHistory["demo"]); got != maxCommandHistoryPerCmd {
		t.Fatalf("expected history cap %d, got %d", maxCommandHistoryPerCmd, got)
	}
}
