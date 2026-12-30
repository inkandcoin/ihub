package plugin

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/inkandcoin/ihub/internal/cards"
	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

// newLinksMux exposes the built-in links engine over the standard plugin HTTP contract
// (GET /tile/cells + /api/links*). The exact same mux runs in-process or in a child process.
func newLinksMux(store *cards.Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tile/cells", func(w http.ResponseWriter, r *http.Request) {
		cells := cardsToWire(store.LinkWallCells(kit.Locale(r)))
		kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": cells})
	})
	mux.HandleFunc("GET /api/links", func(w http.ResponseWriter, r *http.Request) {
		kit.WriteJSON(w, http.StatusOK, store.Index(cards.KindLinks, kit.Locale(r)))
	})
	mux.HandleFunc("POST /api/links", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&body); err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		res, err := store.Save(cards.KindLinks, body)
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, res)
	})
	mux.HandleFunc("DELETE /api/links/{card_id}", func(w http.ResponseWriter, r *http.Request) {
		res, err := store.Remove(cards.KindLinks, r.PathValue("card_id"))
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, res)
	})
	mux.HandleFunc("GET /api/links/favicon/{card_id}", func(w http.ResponseWriter, r *http.Request) {
		data, mime, ok := store.Favicon(r.PathValue("card_id"))
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", mime)
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	})
	return mux
}

func newServicesMux(store *cards.Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tile/cells", func(w http.ResponseWriter, r *http.Request) {
		force := r.URL.Query().Get("refresh") == "true"
		cells := cardsToWire(store.ServiceWallCells(kit.Locale(r), force))
		kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": cells})
	})
	mux.HandleFunc("GET /api/services", func(w http.ResponseWriter, r *http.Request) {
		kit.WriteJSON(w, http.StatusOK, store.Index(cards.KindServices, kit.Locale(r)))
	})
	mux.HandleFunc("POST /api/services", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&body); err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		res, err := store.Save(cards.KindServices, body)
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, res)
	})
	mux.HandleFunc("DELETE /api/services/{card_id}", func(w http.ResponseWriter, r *http.Request) {
		res, err := store.Remove(cards.KindServices, r.PathValue("card_id"))
		if err != nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, res)
	})
	mux.HandleFunc("GET /api/services/{card_id}/probe", func(w http.ResponseWriter, r *http.Request) {
		res, err := store.Probe(r.PathValue("card_id"), kit.Locale(r))
		if err != nil {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		kit.WriteJSON(w, http.StatusOK, res)
	})
	return mux
}

func cardsToWire(in []cards.Cell) []kit.Cell {
	out := make([]kit.Cell, 0, len(in))
	for _, c := range in {
		status := c.Status
		if status != "warn" && status != "alert" {
			status = "ok"
		}
		zone := c.Zone
		if zone != "todo" {
			zone = "status"
		}
		upd := c.UpdatedAt
		wc := kit.Cell{
			ID:         c.ID,
			Title:      c.Title,
			Status:     status,
			Summary:    c.Summary,
			UpdatedAt:  upd,
			Href:       c.Href,
			Zone:       zone,
			Order:      c.Order,
			StaleAfter: c.StaleAfter,
			Source:     c.Source,
			Icon:       c.Icon,
			Variant:    c.Variant,
			Abbr:       c.Abbr,
		}
		for _, d := range c.Detail {
			wc.Detail = append(wc.Detail, kit.DetailItem{
				Text: d.Text, Href: d.Href, Icon: d.Icon,
				Description: d.Description, HrefLAN: d.HrefLAN, HrefWAN: d.HrefWAN,
			})
		}
		for _, b := range c.Blocks {
			wc.Blocks = append(wc.Blocks, kit.Block{Label: b.Label, Value: b.Value, Tone: b.Tone, ValueOnly: b.ValueOnly})
		}
		if c.SourceErr != nil {
			wc.SourceError = &kit.SourceError{Message: c.SourceErr.Message, Hint: c.SourceErr.Hint}
		}
		out = append(out, wc)
	}
	return out
}

