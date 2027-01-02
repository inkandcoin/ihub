package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/capsule"
	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
	"github.com/inkandcoin/ihub/internal/launcher"
	"gopkg.in/yaml.v3"
)

const maxCapsuleJSONBody = 72 * 1024 * 1024 // 32 MiB raw -> ~43 MiB base64, plus margin

type richCapsule struct {
	Name        string         `json:"name"`
	Path        string         `json:"path"`
	URL         string         `json:"url"`
	SizeBytes   int64          `json:"size_bytes"`
	HasData     bool           `json:"has_data"`
	Storage     string         `json:"storage"`
	Upgradeable bool           `json:"upgradeable"`
	Repo        string         `json:"repo,omitempty"`
	Asset       string         `json:"asset,omitempty"`
	Version     string         `json:"version,omitempty"`
	Title       string         `json:"title"`
	Icon        string         `json:"icon"`
	Description string         `json:"description"`
	Order       *int           `json:"order"`
	Enabled     bool           `json:"enabled"`
	Meta        map[string]any `json:"meta"`
	HasBackup   bool           `json:"has_backup"`
	Source      string         `json:"source"`
}

func registerCapsuleRoutes(api *http.ServeMux, deps Dependencies) {
	metaStore := capsule.NewMetaStore(filepath.Join(deps.Paths.StateDir, "capsules.json"))

	localeOf := func(r *http.Request) string {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		return i18n.ResolveLocale(r.URL.Query().Get("locale"), cfg.Locale)
	}

	libraryEnabled := func() bool {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		return cfg.Capsules.Enabled == nil || *cfg.Capsules.Enabled
	}

	buildItem := func(e capsule.Entry, locale string) richCapsule {
		m := metaStore.GetEntry(e.Path)
		sTitle, sIcon, sDesc := metaStore.Scrape(deps.Capsules, e.Path, locale)
		title := m.Title
		if title == "" {
			title = sTitle
		}
		if title == "" {
			title = e.Name
		}
		icon := m.Icon
		if icon == "" {
			icon = sIcon
		}
		desc := m.Description
		if desc == "" {
			desc = sDesc
		}
		metaOut := map[string]any{}
		if m.Title != "" {
			metaOut["title"] = m.Title
		}
		if m.Icon != "" {
			metaOut["icon"] = m.Icon
		}
		if m.Description != "" {
			metaOut["description"] = m.Description
		}
		if m.Order != nil {
			metaOut["order"] = *m.Order
		}
		hasBak, _, _ := deps.Capsules.HasBackup(e.Path)
		storageMode := e.Storage
		if storageMode == "" {
			storageMode = deps.Capsules.StorageModeOf(e.Path)
		}
		return richCapsule{
			Name:        e.Name,
			Path:        e.Path,
			URL:         e.URL,
			SizeBytes:   e.SizeBytes,
			HasData:     e.HasData,
			Storage:     string(storageMode),
			Upgradeable: storageMode != capsule.StorageSelfContained,
			Repo:        m.Repo,
			Asset:       m.Asset,
			Version:     m.Version,
			Title:       title,
			Icon:        icon,
			Description: desc,
			Order:       m.Order,
			Enabled:     !m.Disabled,
			Meta:        metaOut,
			HasBackup:   hasBak,
			Source:      "user",
		}
	}

	allItems := func(locale string) []richCapsule {
		list := deps.Capsules.List()
		out := make([]richCapsule, 0, len(list))
		for _, e := range list {
			out = append(out, buildItem(e, locale))
		}
		sort.Slice(out, func(i, j int) bool {
			oi, oj := out[i].Order, out[j].Order
			if oi != nil && oj != nil && *oi != *oj {
				return *oi < *oj
			}
			if (oi != nil) != (oj != nil) {
				return oi != nil
			}
			return out[i].Path < out[j].Path
		})
		return out
	}

	findItem := func(rel, locale string) (richCapsule, bool) {
		rel = filepath.ToSlash(rel)
		for _, e := range deps.Capsules.List() {
			if e.Path == rel {
				return buildItem(e, locale), true
			}
		}
		return richCapsule{}, false
	}

	existsEntry := func(rel string) bool {
		_, ok := findItem(rel, "")
		return ok
	}

	applyMetaMap := func(cur capsule.Meta, raw map[string]any) (capsule.Meta, error) {
		next := cur
		if s, ok := raw["title"].(string); ok {
			next.Title = strings.TrimSpace(s)
		} else if _, present := raw["title"]; present {
			next.Title = ""
		}
		if s, ok := raw["icon"].(string); ok {
			next.Icon = strings.TrimSpace(s)
		} else if _, present := raw["icon"]; present {
			next.Icon = ""
		}
		if err := capsule.ValidateIcon(next.Icon); err != nil {
			return next, err
		}
		if s, ok := raw["description"].(string); ok {
			next.Description = strings.TrimSpace(s)
		} else if _, present := raw["description"]; present {
			next.Description = ""
		}
		if _, present := raw["order"]; present {
			switch v := raw["order"].(type) {
			case nil:
				next.Order = nil
			case float64:
				iv := int(v)
				if float64(iv) != v {
					return next, errors.New("order must be integer")
				}
				next.Order = &iv
			case string:
				t := strings.TrimSpace(v)
				if t == "" {
					next.Order = nil
				} else if n, err := strconv.Atoi(t); err == nil {
					next.Order = &n
				} else {
					return next, errors.New("order must be integer")
				}
			default:
				return next, errors.New("order must be integer")
			}
		}
		return next, nil
	}

	writeJSONBody := func(w http.ResponseWriter, r *http.Request, v any) error {
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxCapsuleJSONBody))
		if err != nil || len(raw) == 0 {
			return errors.New(i18n.T(localeOf(r), "err.bad_json"))
		}
		if err := json.Unmarshal(raw, v); err != nil {
			return errors.New(i18n.T(localeOf(r), "err.bad_json"))
		}
		return nil
	}

	libraryInfo := func(locale string) map[string]any {
		cfg, _, _ := config.LoadFrom(deps.Paths.ConfigFile)
		enabled := cfg.Capsules.Enabled == nil || *cfg.Capsules.Enabled
		root := deps.Capsules.Root()
		defDir := filepath.Join(deps.Paths.Root, "capsules")
		st, statErr := os.Stat(root)
		exists := statErr == nil && st != nil && st.IsDir()
		notDir := statErr == nil && st != nil && !st.IsDir()
		usingDefault := filepath.Clean(root) == filepath.Clean(defDir)
		problem := any(nil)
		problemDetail := ""
		if !enabled {
			problem = "disabled"
		} else if notDir {
			problem = "not_dir"
		} else if !exists && !usingDefault {
			problem = "missing"
			problemDetail = root
		}

		items := allItems(locale)
		valid := make(map[string]bool, len(items))
		for _, it := range items {
			valid[it.Path] = true
		}
		stale := 0
		for k := range metaStore.All() {
			if !valid[k] {
				stale++
			}
		}
		hosts := cfg.Capsules.ConnectHosts
		if hosts == nil {
			hosts = []string{}
		}
		return map[string]any{
			"ok":                  true,
			"enabled":             enabled,
			"user_dir":            root,
			"default_dir":         defDir,
			"using_default":       usingDefault,
			"configured":          true,
			"problem":             problem,
			"problem_detail":      problemDetail,
			"capsules_dir_exists": exists,
			"count":               len(items),
			"stale_metadata":      stale,
			"max_capsules":        200,
			"max_bytes":           capsule.MaxCapsuleBytes,
			"connect_hosts":       hosts,
			"capsules":            items,
		}
	}

	api.HandleFunc("GET /api/capsules", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, libraryInfo(localeOf(r)))
	})

	api.HandleFunc("GET /api/capsules/market", func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		catalog, err := capsule.FetchCatalog(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error(), "capsules": []any{}})
			return
		}
		installed := allItems(locale)
		byRepo := map[string]richCapsule{}
		byID := map[string]richCapsule{}
		for _, it := range installed {
			if it.Repo != "" {
				byRepo[strings.ToLower(it.Repo)] = it
			}
			byID[strings.ToLower(it.Name)] = it
		}
		out := make([]map[string]any, 0, len(catalog))
		for _, c := range catalog {
			normRepo, _ := capsule.NormalizeRepo(c.Repo)
			var match richCapsule
			var found bool
			if normRepo != "" {
				match, found = byRepo[strings.ToLower(normRepo)]
			}
			if !found {
				match, found = byID[strings.ToLower(c.ID)]
			}
			entry := map[string]any{
				"id":             c.ID,
				"name":           c.Name,
				"name_zh":        c.NameZH,
				"author":         c.Author,
				"description":    c.Description,
				"description_zh": c.DescriptionZH,
				"repo":           c.Repo,
				"asset":          c.Asset,
				"ref":            c.Ref,
				"installed":      found,
			}
			if found {
				entry["installed_relpath"] = match.Path
				entry["installed_version"] = match.Version
				entry["storage"] = match.Storage
				entry["upgradeable"] = match.Upgradeable
			}
			out = append(out, entry)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "capsules": out})
	})

	api.HandleFunc("POST /api/capsules/install", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			ID    string `json:"id"`
			Repo  string `json:"repo"`
			Asset string `json:"asset"`
			Ref   string `json:"ref"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !libraryEnabled() {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_library_disabled")})
			return
		}
		target := strings.TrimSpace(body.ID)
		if target == "" {
			target = strings.TrimSpace(body.Repo)
		}
		if target == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
			return
		}
		res, err := capsule.InstallFromMarket(r.Context(), deps.Capsules, metaStore, target, body.Asset, body.Ref)
		if errors.Is(err, capsule.ErrSelfContainedLocked) {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_self_contained_locked")})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		item, _ := findItem(res.Relpath, locale)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"result":  res,
			"capsule": item,
		})
	}))

	api.HandleFunc("POST /api/capsules/check-updates", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Relpath string `json:"relpath"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body)
		onlyRel := filepath.ToSlash(strings.TrimSpace(body.Relpath))
		results := map[string]capsule.UpdateStatus{}
		for _, it := range allItems(locale) {
			if onlyRel != "" && it.Path != onlyRel {
				continue
			}
			if !it.Upgradeable {
				continue
			}
			m := metaStore.GetEntry(it.Path)
			if strings.TrimSpace(m.Repo) == "" {
				continue
			}
			results[it.Path] = capsule.CheckUpdate(r.Context(), it.Path, m)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "updates": results})
	}))

	api.HandleFunc("POST /api/capsules/import", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Filename      string        `json:"filename"`
			Content       string        `json:"content"`
			ContentBase64 string        `json:"content_base64"`
			Path          string        `json:"path"`
			SourceURL     string        `json:"source_url"`
			Replace       bool          `json:"replace"`
			Meta          *capsule.Meta `json:"meta"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !libraryEnabled() {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_library_disabled")})
			return
		}

		root := deps.Capsules.Root()
		var data []byte
		suggestedName := strings.TrimSpace(body.Filename)

		switch {
		case strings.TrimSpace(body.SourceURL) != "":
			rawURL := strings.TrimSpace(body.SourceURL)
			u, err := url.Parse(rawURL)
			loopback := false
			if u != nil {
				if strings.EqualFold(u.Hostname(), "localhost") {
					loopback = true
				} else if ip := net.ParseIP(u.Hostname()); ip != nil && ip.IsLoopback() {
					loopback = true
				}
			}
			if err != nil || u == nil || (u.Scheme != "https" && !(u.Scheme == "http" && loopback)) {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_bad_url")})
				return
			}
			if suggestedName == "" {
				suggestedName = path.Base(u.Path)
			}
			client := &http.Client{Timeout: 20 * time.Second}
			resp, err := client.Get(rawURL)
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": fmt.Sprintf("download failed: HTTP %d", resp.StatusCode)})
				return
			}
			data, err = io.ReadAll(io.LimitReader(resp.Body, capsule.MaxCapsuleBytes+1))
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			if len(data) > capsule.MaxCapsuleBytes {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_too_large")})
				return
			}
		case strings.TrimSpace(body.Path) != "":
			p := config.ExpandHome(strings.TrimSpace(body.Path))
			abs, err := filepath.Abs(p)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
				return
			}
			st, err := os.Stat(abs)
			if err != nil || st.IsDir() {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": errNotFoundMsg(locale)})
				return
			}
			if st.Size() > capsule.MaxCapsuleBytes {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_too_large")})
				return
			}
			// Already an entry inside the library: don't copy a capsule onto itself.
			if relIn, rerr := filepath.Rel(root, abs); rerr == nil && relIn != "." && !strings.HasPrefix(relIn, "..") && !strings.HasPrefix(filepath.Base(relIn), ".") {
				if strings.HasSuffix(strings.ToLower(relIn), ".html") || strings.HasSuffix(strings.ToLower(relIn), ".htm") {
					relSlash := filepath.ToSlash(relIn)
					applyOptionalMeta(metaStore, relSlash, body.Meta)
					item, _ := findItem(relSlash, locale)
					writeJSON(w, http.StatusOK, map[string]any{
						"ok": true, "unchanged": true, "replaced": false, "relpath": relSlash,
						"path": relSlash, "bytes": len(mustRead(abs)), "capsules_dir": root, "capsule": item,
					})
					return
				}
			}
			suggestedName = filepath.Base(abs)
			data, err = os.ReadFile(abs)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		case body.ContentBase64 != "":
			dec, err := base64.StdEncoding.DecodeString(body.ContentBase64)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.bad_json")})
				return
			}
			data = dec
		default:
			data = []byte(body.Content)
		}

		if len(data) == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_empty")})
			return
		}
		if len(data) > capsule.MaxCapsuleBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_too_large")})
			return
		}
		name, err := capsule.SanitizeImportName(suggestedName)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
			return
		}
		if _, err := deps.Capsules.ResolveSafe(name); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
			return
		}

		unchanged := false
		replaced := false
		target := filepath.Join(root, name)
		if existing, rerr := os.ReadFile(target); rerr == nil {
			if !body.Replace && bytes.Equal(existing, data) {
				unchanged = true
			} else if body.Replace {
				if deps.Capsules.StorageModeOf(name) == capsule.StorageSelfContained {
					writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_self_contained_locked")})
					return
				}
				replaced = true
			} else {
				stem := strings.TrimSuffix(name, filepath.Ext(name))
				ext := strings.ToLower(filepath.Ext(name))
				for i := 2; i < 10000; i++ {
					cand := fmt.Sprintf("%s-%d%s", stem, i, ext)
					if _, serr := os.Stat(filepath.Join(root, cand)); errors.Is(serr, os.ErrNotExist) {
						name = cand
						target = filepath.Join(root, name)
						break
					}
				}
			}
		}
		if !unchanged {
			if _, err := deps.Capsules.Save(name, data, ""); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		}
		applyOptionalMeta(metaStore, name, body.Meta)
		item, _ := findItem(name, locale)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"relpath":      name,
			"path":         name,
			"bytes":        len(data),
			"replaced":     replaced,
			"unchanged":    unchanged,
			"capsules_dir": root,
			"capsule":      item,
		})
	}))

	api.HandleFunc("POST /api/capsules/upgrade", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Relpath       string `json:"relpath"`
			Content       string `json:"content"`
			ContentBase64 string `json:"content_base64"`
			Path          string `json:"path"`
			SourceURL     string `json:"source_url"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if !libraryEnabled() {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_library_disabled")})
			return
		}
		rel := filepath.ToSlash(strings.TrimSpace(body.Relpath))
		if rel == "" || !existsEntry(rel) {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": i18n.T(locale, "err.not_found")})
			return
		}
		if deps.Capsules.StorageModeOf(rel) == capsule.StorageSelfContained {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_self_contained_locked")})
			return
		}

		// When no explicit source/content is supplied, upgrade from the capsule's bound GitHub repo (Release -> main fallback).
		if strings.TrimSpace(body.SourceURL) == "" && strings.TrimSpace(body.Path) == "" && body.ContentBase64 == "" && body.Content == "" {
			m := metaStore.GetEntry(rel)
			if strings.TrimSpace(m.Repo) == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_empty")})
				return
			}
			res, err := capsule.InstallFromMarket(r.Context(), deps.Capsules, metaStore, m.Repo, m.Asset, "")
			if errors.Is(err, capsule.ErrSelfContainedLocked) {
				writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_self_contained_locked")})
				return
			}
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			item, _ := findItem(res.Relpath, locale)
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":      true,
				"relpath": res.Relpath,
				"bytes":   res.Bytes,
				"etag":    res.ETag,
				"result":  res,
				"capsule": item,
			})
			return
		}

		var data []byte
		switch {
		case strings.TrimSpace(body.SourceURL) != "":
			rawURL := strings.TrimSpace(body.SourceURL)
			u, err := url.Parse(rawURL)
			loopback := false
			if u != nil {
				if strings.EqualFold(u.Hostname(), "localhost") {
					loopback = true
				} else if ip := net.ParseIP(u.Hostname()); ip != nil && ip.IsLoopback() {
					loopback = true
				}
			}
			if err != nil || u == nil || (u.Scheme != "https" && !(u.Scheme == "http" && loopback)) {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_bad_url")})
				return
			}
			client := &http.Client{Timeout: 20 * time.Second}
			resp, err := client.Get(rawURL)
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": fmt.Sprintf("download failed: HTTP %d", resp.StatusCode)})
				return
			}
			data, err = io.ReadAll(io.LimitReader(resp.Body, capsule.MaxCapsuleBytes+1))
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		case strings.TrimSpace(body.Path) != "":
			p := config.ExpandHome(strings.TrimSpace(body.Path))
			abs, err := filepath.Abs(p)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
				return
			}
			st, err := os.Stat(abs)
			if err != nil || st.IsDir() {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": errNotFoundMsg(locale)})
				return
			}
			if st.Size() > capsule.MaxCapsuleBytes {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_too_large")})
				return
			}
			data, err = os.ReadFile(abs)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
		case body.ContentBase64 != "":
			dec, err := base64.StdEncoding.DecodeString(body.ContentBase64)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.bad_json")})
				return
			}
			data = dec
		default:
			data = []byte(body.Content)
		}

		if len(data) == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_empty")})
			return
		}
		if len(data) > capsule.MaxCapsuleBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_too_large")})
			return
		}

		etag, err := deps.Capsules.Upgrade(rel, data)
		if errors.Is(err, capsule.ErrSelfContainedLocked) {
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_self_contained_locked")})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		item, _ := findItem(rel, locale)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"relpath": rel,
			"bytes":   len(data),
			"etag":    etag,
			"capsule": item,
		})
	}))

	api.HandleFunc("POST /api/capsules/meta", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var raw map[string]any
		if err := writeJSONBody(w, r, &raw); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		rel, _ := raw["relpath"].(string)
		rel = filepath.ToSlash(strings.TrimSpace(rel))
		if rel == "" || !existsEntry(rel) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
			return
		}
		cur := metaStore.GetEntry(rel)
		next := cur
		var err error
		if b, ok := raw["reset"].(bool); ok && b {
			next.Title, next.Icon, next.Description, next.Order = "", "", "", nil
		} else {
			next, err = applyMetaMap(cur, raw)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_icon")})
				return
			}
		}
		if err := metaStore.Set(rel, next); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		item, _ := findItem(rel, locale)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "capsule": item})
	}))

	api.HandleFunc("POST /api/capsules/toggle", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Relpath string `json:"relpath"`
			Enabled bool   `json:"enabled"`
		}
		if err := writeJSONBody(w, r, &body); err != nil || !existsEntry(filepath.ToSlash(strings.TrimSpace(body.Relpath))) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_invalid_name")})
			return
		}
		rel := filepath.ToSlash(strings.TrimSpace(body.Relpath))
		m := metaStore.GetEntry(rel)
		m.Disabled = !body.Enabled
		if err := metaStore.Set(rel, m); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "enabled": body.Enabled})
	}))

	api.HandleFunc("POST /api/capsules/delete", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Relpath    string `json:"relpath"`
			RemoveData bool   `json:"remove_data"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		rel := filepath.ToSlash(strings.TrimSpace(body.Relpath))
		if !existsEntry(rel) {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": i18n.T(locale, "err.not_found")})
			return
		}
		keptData, err := deps.Capsules.Remove(rel, body.RemoveData)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		_ = metaStore.Set(rel, capsule.Meta{})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "kept_data": keptData, "removed": rel})
	}))

	api.HandleFunc("POST /api/capsules/restore", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		locale := localeOf(r)
		var body struct {
			Relpath string `json:"relpath"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		etag, err := deps.Capsules.RestoreBackup(filepath.ToSlash(strings.TrimSpace(body.Relpath)))
		if err != nil {
			if errors.Is(err, capsule.ErrNotFound) {
				writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": i18n.T(locale, "err.capsule_no_backup")})
			} else {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "relpath": body.Relpath, "etag": etag})
	}))

	api.HandleFunc("POST /api/capsules/ensure", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Path string `json:"path"`
		}
		if err := writeJSONBody(w, r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		rawPath := strings.TrimSpace(body.Path)
		dir := filepath.Join(deps.Paths.Root, "capsules")
		cfgDirVal := ""
		if rawPath != "" {
			dir = config.ExpandHome(rawPath)
			abs, err := filepath.Abs(dir)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
				return
			}
			dir = abs
			cfgDirVal = dir
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if _, err := config.PatchYAML(deps.Paths.ConfigFile, func(doc *yaml.Node) error {
			if err := config.SetYAMLPath(doc, []string{"capsules", "dir"}, scalarNode(cfgDirVal)); err != nil {
				return err
			}
			var bn yaml.Node
			if err := bn.Encode(true); err != nil {
				return err
			}
			return config.SetYAMLPath(doc, []string{"capsules", "enabled"}, &bn)
		}); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		restartRequired := filepath.Clean(dir) != filepath.Clean(deps.Capsules.Root())
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "capsules_dir": dir, "restart_required": restartRequired})
	}))

	api.HandleFunc("POST /api/capsules/open-folder", withManagementAuth(deps, func(w http.ResponseWriter, r *http.Request) {
		root := deps.Capsules.Root()
		if err := os.MkdirAll(root, 0o755); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		launcher.OpenExternalURL(root)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": root})
	}))
}

func applyOptionalMeta(metaStore *capsule.MetaStore, rel string, m *capsule.Meta) {
	if m == nil {
		return
	}
	cur := metaStore.GetEntry(rel)
	if m.Title != "" {
		cur.Title = strings.TrimSpace(m.Title)
	}
	if m.Icon != "" && capsule.ValidateIcon(m.Icon) == nil {
		cur.Icon = strings.TrimSpace(m.Icon)
	}
	if m.Description != "" {
		cur.Description = strings.TrimSpace(m.Description)
	}
	if m.Order != nil {
		cur.Order = m.Order
	}
	_ = metaStore.Set(rel, cur)
}

func errNotFoundMsg(locale string) string {
	return i18n.T(locale, "err.not_found")
}

func mustRead(p string) []byte {
	b, _ := os.ReadFile(p)
	return b
}

// nonHTMLContentType guesses a sensible MIME type for sandbox data files served under /capsules/.
func nonHTMLContentType(filePath string) string {
	ext := strings.ToLower(filepath.Ext(filePath))
	if ext == ".json" {
		return "application/json; charset=utf-8"
	}
	if ext == ".js" || ext == ".mjs" {
		return "text/javascript; charset=utf-8"
	}
	ct := mime.TypeByExtension(ext)
	if ct == "" {
		return "application/octet-stream"
	}
	return ct
}
