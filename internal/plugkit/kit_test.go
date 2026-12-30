package plugkit

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestStaleListenerDoesNotUnlinkReplacementSocket(t *testing.T) {
	dir, err := os.MkdirTemp("", "sockt")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "t.sock")

	lnA, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	lnA.(*net.UnixListener).SetUnlinkOnClose(false)
	fiA, err := os.Stat(sockPath)
	if err != nil {
		t.Fatal(err)
	}

	// Simulate a replacement instance binding the same pathname after removing the old entry.
	_ = os.Remove(sockPath)
	lnB, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lnB.Close()
	lnB.(*net.UnixListener).SetUnlinkOnClose(false)
	fiB, err := os.Stat(sockPath)
	if err != nil {
		t.Fatal(err)
	}

	// Old listener closes (which with default unlink-on-close would have removed lnB's path).
	_ = lnA.Close()
	removeSocketIfSameFile(sockPath, fiA)

	if _, err := os.Stat(sockPath); err != nil {
		t.Fatalf("replacement socket file was deleted by stale listener cleanup: %v", err)
	}
	conn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatalf("cannot dial replacement socket: %v", err)
	}
	_ = conn.Close()

	// Only matching inode cleanup may unlink.
	removeSocketIfSameFile(sockPath, fiB)
	if _, err := os.Stat(sockPath); !os.IsNotExist(err) {
		t.Fatalf("expected socket removed by owner cleanup, stat err=%v", err)
	}
}
