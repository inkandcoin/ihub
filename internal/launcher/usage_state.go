package launcher

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

const (
	maxFrecencyEntries       = 400
	maxCommandHistoryPerCmd  = 20
	maxCommandHistoryLineLen = 512
)

// UsageEntry tracks usage count and last-used unix timestamp for one launcher item key.
type UsageEntry struct {
	Count    int   `json:"count"`
	LastUsed int64 `json:"last_used"`
}

// CommandHistoryItem stores one previously executed launcher command line.
type CommandHistoryItem struct {
	Command string `json:"command"`
	Line    string `json:"line"`
	UsedAt  int64  `json:"used_at"`
}

// UsageSnapshot is the JSON-serializable state persisted in ~/.ihub/state/launcher_usage.json.
type UsageSnapshot struct {
	Version        int                             `json:"version"`
	Frecency       map[string]UsageEntry           `json:"frecency"`
	CommandHistory map[string][]CommandHistoryItem `json:"command_history"`
}

// UsageStore manages machine-written launcher frecency & command history in state/.
type UsageStore struct {
	mu    sync.Mutex
	path  string
	state UsageSnapshot
	nowFn func() time.Time
}

// NewUsageStore initializes a thread-safe store at <StateDir>/launcher_usage.json.
func NewUsageStore(paths config.Paths) *UsageStore {
	s := &UsageStore{
		path:  filepath.Join(paths.StateDir, "launcher_usage.json"),
		state: emptyUsageSnapshot(),
		nowFn: time.Now,
	}
	s.loadLocked()
	return s
}

func emptyUsageSnapshot() UsageSnapshot {
	return UsageSnapshot{
		Version:        1,
		Frecency:       map[string]UsageEntry{},
		CommandHistory: map[string][]CommandHistoryItem{},
	}
}

func (s *UsageStore) loadLocked() {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	var doc UsageSnapshot
	if err := json.Unmarshal(raw, &doc); err != nil {
		return
	}
	if doc.Frecency == nil {
		doc.Frecency = map[string]UsageEntry{}
	}
	if doc.CommandHistory == nil {
		doc.CommandHistory = map[string][]CommandHistoryItem{}
	}
	if doc.Version <= 0 {
		doc.Version = 1
	}
	s.state = doc
}

func (s *UsageStore) saveLocked() error {
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(s.path, append(raw, '\n'), 0o600)
}

// Snapshot returns a defensive copy of the current usage state.
func (s *UsageStore) Snapshot() UsageSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.copyLocked()
}

func (s *UsageStore) copyLocked() UsageSnapshot {
	out := UsageSnapshot{
		Version:        s.state.Version,
		Frecency:       make(map[string]UsageEntry, len(s.state.Frecency)),
		CommandHistory: make(map[string][]CommandHistoryItem, len(s.state.CommandHistory)),
	}
	for k, v := range s.state.Frecency {
		out.Frecency[k] = v
	}
	for cmd, list := range s.state.CommandHistory {
		cp := make([]CommandHistoryItem, len(list))
		copy(cp, list)
		out.CommandHistory[cmd] = cp
	}
	return out
}

// RecordHit increments usage count for an item key (e.g. "tool:rss", "capsule:foo.html").
func (s *UsageStore) RecordHit(key string) (UsageSnapshot, error) {
	key = strings.TrimSpace(key)
	if key == "" || len(key) > 256 {
		return s.Snapshot(), nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	cur := s.state.Frecency[key]
	cur.Count++
	cur.LastUsed = s.nowFn().Unix()
	s.state.Frecency[key] = cur

	if len(s.state.Frecency) > maxFrecencyEntries {
		type kv struct {
			k string
			t int64
		}
		all := make([]kv, 0, len(s.state.Frecency))
		for k, v := range s.state.Frecency {
			all = append(all, kv{k: k, t: v.LastUsed})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].t < all[j].t })
		excess := len(all) - maxFrecencyEntries
		for i := 0; i < excess; i++ {
			delete(s.state.Frecency, all[i].k)
		}
	}

	err := s.saveLocked()
	return s.copyLocked(), err
}

// RecordCommand saves a deduplicated command line to the front of that command's history.
func (s *UsageStore) RecordCommand(command, line string) (UsageSnapshot, error) {
	command = strings.TrimSpace(command)
	line = strings.TrimSpace(line)
	if command == "" || line == "" {
		return s.Snapshot(), nil
	}
	if len(line) > maxCommandHistoryLineLen {
		line = line[:maxCommandHistoryLineLen]
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFn().Unix()
	existing := s.state.CommandHistory[command]
	next := make([]CommandHistoryItem, 0, minIntLauncher(len(existing)+1, maxCommandHistoryPerCmd))
	next = append(next, CommandHistoryItem{
		Command: command,
		Line:    line,
		UsedAt:  now,
	})
	for _, it := range existing {
		if it.Line == line {
			continue
		}
		if len(next) >= maxCommandHistoryPerCmd {
			break
		}
		next = append(next, it)
	}
	s.state.CommandHistory[command] = next

	err := s.saveLocked()
	return s.copyLocked(), err
}
