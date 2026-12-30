package plugin

import (
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/inkandcoin/ihub/internal/clipboard"
	"github.com/inkandcoin/ihub/internal/i18n"
	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

// SetClipboardStore binds the host's shared clipboard store (watched in background) to the
// in-process clipboard plugin so both share one store and one on-disk file.
func (m *Manager) SetClipboardStore(s *clipboard.Store) {
	if s == nil {
		return
	}
	m.clipMu.Lock()
	m.clipStore = s
	m.clipMu.Unlock()
}

// SetBuiltinHooks binds host-native window callbacks used by clipboard auto-paste.
func (m *Manager) SetBuiltinHooks(hideLauncher func()) {
	m.clipMu.Lock()
	m.hideLauncher = hideLauncher
	m.clipMu.Unlock()
}

func (m *Manager) getClipStore() *clipboard.Store {
	m.clipMu.RLock()
	s := m.clipStore
	m.clipMu.RUnlock()
	if s != nil {
		return s
	}
	m.clipMu.Lock()
	defer m.clipMu.Unlock()
	if m.clipStore == nil {
		m.clipStore = clipboard.NewStore(m.paths)
	}
	return m.clipStore
}

func (m *Manager) getHideLauncher() func() {
	m.clipMu.RLock()
	defer m.clipMu.RUnlock()
	return m.hideLauncher
}

// clipboardBuiltinEntry registers clipboard as an in-process-only plugin:
// its store and paste hooks stay native, exposed through the standard plugin contract.
func (m *Manager) clipboardBuiltinEntry() builtinEntry {
	manifest := Manifest{
		ID:              "clipboard",
		Version:         "0.1.0",
		Name:            bi("Clipboard", "剪贴板"),
		Description:     bi("Lightweight clipboard history with smart preview and quick paste", "轻量剪贴板历史、智能富预览与一键粘贴"),
		Icon:            "clipboard",
		Transport:       "auto",
		DefaultRuntime:  "inprocess",
		InProcessOnly:   true,
		CacheTTLSeconds: 10,
		Tiles: []TileSpec{
			{ID: "clipboard", Title: bi("Clipboard", "剪贴板"), Path: "/tile/cells"},
		},
		APIPrefixes: []string{"/api/clipboard"},
	}
	return builtinEntry{
		manifest: manifest,
		newHandler: func() http.Handler {
			return newClipboardMux(m.getClipStore, m.getHideLauncher)
		},
	}
}

func newClipboardMux(getStore func() *clipboard.Store, getHideLauncher func() func()) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /tile/cells", func(w http.ResponseWriter, r *http.Request) {
		store := getStore()
		locale := kit.Locale(r)
		st := clipboard.Status(store)
		recent := store.List(clipboard.Query{Limit: 4})

		watchLabel := "手动"
		watchTone := ""
		if st.Watching {
			watchLabel = "运行中"
			watchTone = "ok"
		}
		if !kit.IsZh(locale) {
			if st.Watching {
				watchLabel = "Live"
			} else {
				watchLabel = "API"
			}
		}
		labelTotal, labelPin, labelWatch := "总计", "置顶", "监听"
		if !kit.IsZh(locale) {
			labelTotal, labelPin, labelWatch = "Total", "Pinned", "Watch"
		}

		detail := make([]kit.DetailItem, 0, len(recent))
		for _, c := range recent {
			desc := c.Kind
			if c.SourceApp != "" {
				desc += " · " + c.SourceApp
			}
			detail = append(detail, kit.DetailItem{Text: c.Preview, Description: desc})
		}

		cell := kit.Cell{
			ID:         "clipboard.history",
			Title:      i18n.T(locale, "status.clipboard"),
			Status:     "ok",
			Summary:    i18n.T(locale, "status.clipboard_summary", st.TotalItems, st.PinnedItems),
			UpdatedAt:  time.Now().Unix(),
			Zone:       "status",
			Order:      25,
			StaleAfter: 30,
			Source:     "clipboard",
			Icon:       "clipboard",
			Blocks: []kit.Block{
				{Label: labelTotal, Value: strconv.Itoa(st.TotalItems), Tone: "ok"},
				{Label: labelPin, Value: strconv.Itoa(st.PinnedItems)},
				{Label: labelWatch, Value: watchLabel, Tone: watchTone},
			},
			Detail: detail,
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": []kit.Cell{cell}})
	})

	mux.HandleFunc("GET /api/clipboard", func(w http.ResponseWriter, r *http.Request) {
		store := getStore()
		q := r.URL.Query()
		limit, _ := strconv.Atoi(q.Get("limit"))
		items := store.List(clipboard.Query{
			Text:       q.Get("q"),
			Kind:       q.Get("kind"),
			PinnedOnly: q.Get("pinned") == "true" || q.Get("pinned") == "1",
			Limit:      limit,
		})
		total, pinned := store.Count()
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"total":  total,
			"pinned": pinned,
			"count":  len(items),
			"items":  items,
			"status": clipboard.Status(store),
		})
	})

	mux.HandleFunc("POST /api/clipboard", func(w http.ResponseWriter, r *http.Request) {
		store := getStore()
		var body struct {
			Content   string `json:"content"`
			Kind      string `json:"kind"`
			SourceApp string `json:"source_app"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 2*1024*1024)).Decode(&body); err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		item, err := store.Record(clipboard.NewClip{Kind: body.Kind, Content: body.Content, SourceApp: body.SourceApp})
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "item": item})
	})

	mux.HandleFunc("DELETE /api/clipboard", func(w http.ResponseWriter, r *http.Request) {
		removed, err := getStore().ClearUnpinned()
		if err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": removed})
	})

	mux.HandleFunc("GET /api/clipboard/status", func(w http.ResponseWriter, r *http.Request) {
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "status": clipboard.Status(getStore())})
	})

	mux.HandleFunc("POST /api/clipboard/accessibility", func(w http.ResponseWriter, r *http.Request) {
		trusted := clipboard.PromptAccessibility()
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"ax_trusted": trusted,
			"status":     clipboard.Status(getStore()),
		})
	})

	mux.HandleFunc("GET /api/clipboard/media/{file}", func(w http.ResponseWriter, r *http.Request) {
		raw, err := getStore().ReadMedia(r.PathValue("file"))
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		_, _ = w.Write(raw)
	})

	mux.HandleFunc("POST /api/clipboard/{id}/pin", func(w http.ResponseWriter, r *http.Request) {
		store := getStore()
		id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid id"})
			return
		}
		item, ok, err := store.TogglePin(id)
		if err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !ok {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
			return
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "item": item})
	})

	mux.HandleFunc("POST /api/clipboard/{id}/paste", func(w http.ResponseWriter, r *http.Request) {
		store := getStore()
		id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid id"})
			return
		}
		item, ok := store.Get(id)
		if !ok {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
			return
		}
		var body struct {
			AutoPaste bool `json:"auto_paste"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
		if body.AutoPaste && clipboard.IsAccessibilityTrusted() {
			if hide := getHideLauncher(); hide != nil {
				hide()
			}
		}
		res := clipboard.WriteAndPaste(store, item, body.AutoPaste)
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok":     res.OK,
			"pasted": res.Pasted,
			"code":   res.Code,
			"item":   item,
		})
	})

	mux.HandleFunc("DELETE /api/clipboard/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid id"})
			return
		}
		deleted, err := getStore().Delete(id)
		if err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !deleted {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
			return
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": true})
	})

	return mux
}

