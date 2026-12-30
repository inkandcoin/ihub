package cards

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/favicon"
)

const svcCacheTTL = 60 * time.Second

type svcState struct {
	cells     []Cell
	at        time.Time
	refreshCh chan struct{} // non-nil while a refresh is running
}

// Store serves in-process services and links for HTTP routes and the wall.
type Store struct {
	paths config.Paths
	fav   *favicon.Store

	mu      sync.Mutex
	colOnce sync.Once
	svcMap  map[string]*svcState
	favMu   sync.Mutex
}

// NewStore creates the built-in cards store rooted at the config directory.
func NewStore(paths config.Paths) *Store {
	return &Store{
		paths:  paths,
		fav:    favicon.NewStore(newFavDir(paths)),
		svcMap: map[string]*svcState{},
	}
}

func (s *Store) root() string {
	if s.paths.Root != "" {
		return s.paths.Root
	}
	return filepath.Dir(s.paths.ConfigFile)
}

func newFavDir(paths config.Paths) string {
	cacheDir := paths.CacheDir
	if cacheDir == "" {
		cacheDir = filepath.Join(paths.Root, "cache")
	}
	newDir := filepath.Join(cacheDir, "favicons")
	favicon.MigrateDir(newDir, filepath.Join(paths.Root, "favicons"))
	return newDir
}

// dirFor returns data/<kind>/ for user-curated link/service YAML files and migrates legacy root files once.
func (s *Store) dirFor(kind Kind) string {
	base := s.paths.DataDir
	if base == "" {
		base = filepath.Join(s.root(), "data")
	}
	s.colOnce.Do(func() {
		for _, k := range []Kind{KindLinks, KindServices} {
			spec := Spec(k)
			target := filepath.Join(base, string(k), spec.FileName)
			legacy := filepath.Join(s.root(), spec.FileName)
			if _, err := os.Stat(target); os.IsNotExist(err) {
				if fi, lerr := os.Stat(legacy); lerr == nil && !fi.IsDir() {
					if os.MkdirAll(filepath.Dir(target), 0o755) == nil {
						_ = os.Rename(legacy, target)
					}
				}
			}
		}
	})
	return filepath.Join(base, string(kind))
}

// Index returns the /api/links or /api/services response body.
func (s *Store) Index(kind Kind, locale string) map[string]any {
	cfg := Load(s.dirFor(kind), kind, locale)
	return map[string]any{
		"ok":          true,
		"groups":      cfg.Groups,
		"total":       len(FlatEntries(cfg)),
		"warnings":    cfg.Warnings,
		"config_path": cfg.Path,
	}
}

// WallCells returns all enabled svc.* cells plus link.group.* cells.
func (s *Store) WallCells(locale string, force bool) []Cell {
	return append(s.ServiceWallCells(locale, force), s.LinkWallCells(locale)...)
}

// ServiceWallCells returns the enabled svc.* service cards (SWR cached).
func (s *Store) ServiceWallCells(locale string, force bool) []Cell {
	return s.serviceCells(locale, force)
}

// LinkWallCells returns the link.group.* bookmark group cells (never touches the network).
func (s *Store) LinkWallCells(locale string) []Cell {
	now := time.Now().Unix()
	linkCfg := Load(s.dirFor(KindLinks), KindLinks, locale)

	linkCells := []Cell{}
	seen := map[string]bool{}
	for idx, group := range linkCfg.Groups {
		gname := group.Name
		baseGID := slugify(gname)
		if strings.TrimSpace(gname) == "" {
			baseGID = slugify("default")
		}
		gid := baseGID
		for n := 2; seen[gid]; n++ {
			gid = baseGID + "-" + strconv.Itoa(n)
		}
		seen[gid] = true
		title := gname
		if strings.TrimSpace(title) == "" {
			title = ct(locale, "no_group", nil)
		}
		title = clipRunes(title, 16)

		detail := []DetailItem{}
		for i, e := range group.Entries {
			if i >= 5 {
				break
			}
			icon := ""
			trimmedIcon := strings.TrimSpace(e.Icon)
			if strings.HasPrefix(trimmedIcon, "data:") || strings.HasPrefix(trimmedIcon, "http://") || strings.HasPrefix(trimmedIcon, "https://") {
				icon = trimmedIcon
			} else if e.Href != "" {
				icon = "/api/links/favicon/" + e.ID
			}
			detail = append(detail, DetailItem{
				Text:        e.Title,
				Href:        e.Href,
				Description: e.Description,
				HrefLAN:     e.HrefLAN,
				HrefWAN:     e.HrefWAN,
				Icon:        icon,
			})
		}
		linkCells = append(linkCells, Cell{
			ID:         "link.group." + gid,
			Title:      title,
			Status:     "ok",
			Summary:    ct(locale, "links.group.count", map[string]any{"count": len(group.Entries)}),
			UpdatedAt:  now,
			Href:       "/?tool=links",
			Zone:       "status",
			Order:      100 + idx,
			StaleAfter: 7200,
			Source:     "links:group:" + gid,
			Detail:     detail,
		})
	}
	return linkCells
}

func (s *Store) serviceCells(locale string, force bool) []Cell {
	s.mu.Lock()
	st := s.svcMap[locale]
	if st == nil {
		st = &svcState{}
		s.svcMap[locale] = st
	}
	for st.refreshCh != nil {
		if st.cells != nil && !force {
			cells := st.cells
			s.mu.Unlock()
			return cells
		}
		ch := st.refreshCh
		s.mu.Unlock()
		<-ch
		s.mu.Lock()
	}
	if st.cells != nil && !force && time.Since(st.at) < svcCacheTTL {
		cells := st.cells
		s.mu.Unlock()
		return cells
	}
	if st.cells != nil && !force {
		// Stale-while-revalidate: serve immediately, refresh once in background.
		ch := make(chan struct{})
		st.refreshCh = ch
		s.mu.Unlock()
		go s.runServiceRefresh(locale, ch)
		return st.cells
	}
	ch := make(chan struct{})
	st.refreshCh = ch
	s.mu.Unlock()

	cells := s.computeServiceCells(locale)

	s.mu.Lock()
	st.cells = cells
	st.at = time.Now()
	st.refreshCh = nil
	close(ch)
	s.mu.Unlock()
	return cells
}

func (s *Store) runServiceRefresh(locale string, ch chan struct{}) {
	cells := s.computeServiceCells(locale)
	s.mu.Lock()
	if st := s.svcMap[locale]; st != nil {
		st.cells = cells
		st.at = time.Now()
		st.refreshCh = nil
	}
	close(ch)
	s.mu.Unlock()
}

func (s *Store) computeServiceCells(locale string) []Cell {
	cfg := Load(s.dirFor(KindServices), KindServices, locale)
	entries := FlatEntries(cfg)
	env := config.LoadEnv(s.paths.EnvFile)
	outcomes := fetchServiceCards(entries, env, locale)

	now := time.Now().Unix()
	cells := []Cell{}
	for order, card := range entries {
		if !card.Enabled {
			continue
		}
		out := outcomes[card.ID]
		refresh := defaultSvcTTL
		for _, w := range card.Widgets {
			if w.Refresh > 0 {
				refresh = w.Refresh
				break
			}
		}
		href := card.Href
		if href == "" {
			href = card.Monitor
		}
		if href == "" {
			href = "/?tool=services"
		}
		srcTarget := card.Href
		if srcTarget == "" {
			srcTarget = card.Monitor
		}
		if srcTarget == "" {
			srcTarget = card.Ping
		}
		if srcTarget == "" {
			srcTarget = card.ID
		}
		staleAfter := refresh * 2
		if staleAfter < 600 {
			staleAfter = 600
		}
		cell := Cell{
			ID:         "svc." + card.ID,
			Title:      card.Title,
			UpdatedAt:  now,
			Href:       href,
			Zone:       "status",
			Order:      100 + order,
			StaleAfter: staleAfter,
			Source:     "services:" + safeURL(srcTarget),
		}
		if out.OK {
			cell.Status = out.Status
			cell.Summary = out.Summary
			cell.Detail = out.Detail
			cell.Blocks = out.Blocks
			cell.Icon = out.Icon
			cell.Variant = out.Variant
			cell.Abbr = out.Abbr
		} else {
			cell.Status = "warn"
			cell.Summary = clipSummary(out.ErrMsg, 80)
			cell.SourceErr = &SourceError{Message: out.ErrMsg, Hint: out.ErrHint}
		}
		cells = append(cells, cell)
	}
	return cells
}

func (s *Store) invalidateServices() {
	s.mu.Lock()
	s.svcMap = map[string]*svcState{}
	s.mu.Unlock()
}

// Probe evaluates one service card immediately, bypassing the wall TTL cache.
func (s *Store) Probe(cardID, locale string) (map[string]any, error) {
	cfg := Load(s.dirFor(KindServices), KindServices, locale)
	for _, card := range FlatEntries(cfg) {
		if card.ID != cardID {
			continue
		}
		env := config.LoadEnv(s.paths.EnvFile)
		res := fetchServiceCards([]Entry{card}, env, locale)[card.ID]
		return map[string]any{
			"ok":     true,
			"id":     cardID,
			"card":   card,
			"result": outcomeJSON(res),
		}, nil
	}
	return nil, errors.New("service not found: " + cardID)
}

func outcomeJSON(out outcome) map[string]any {
	if !out.OK {
		return map[string]any{
			"ok":    false,
			"error": map[string]string{"message": out.ErrMsg, "hint": out.ErrHint},
		}
	}
	blocks := out.Blocks
	if blocks == nil {
		blocks = []Block{}
	}
	detail := out.Detail
	if detail == nil {
		detail = []DetailItem{}
	}
	return map[string]any{
		"ok":      true,
		"status":  out.Status,
		"summary": out.Summary,
		"detail":  detail,
		"blocks":  blocks,
		"icon":    out.Icon,
		"variant": out.Variant,
		"abbr":    out.Abbr,
	}
}

// Favicon returns cached (or freshly fetched) icon bytes for one bookmark.
func (s *Store) Favicon(cardID string) ([]byte, string, bool) {
	cfg := Load(s.dirFor(KindLinks), KindLinks, "zh-CN")
	var found *Entry
	for _, e := range FlatEntries(cfg) {
		if e.ID == cardID {
			ec := e
			found = &ec
			break
		}
	}
	if found == nil {
		return nil, "", false
	}
	icon := strings.TrimSpace(found.Icon)
	if strings.HasPrefix(icon, "data:") {
		comma := strings.IndexByte(icon, ',')
		if comma < 0 {
			return nil, "", false
		}
		header := icon[:comma]
		payload := icon[comma+1:]
		mime := "image/png"
		parts := strings.SplitN(strings.TrimPrefix(header, "data:"), ";", 2)
		if parts[0] != "" {
			mime = parts[0]
		}
		raw, err := base64.StdEncoding.DecodeString(payload)
		if err != nil {
			return nil, "", false
		}
		return raw, mime, true
	}
	direct := ""
	if strings.HasPrefix(icon, "http://") || strings.HasPrefix(icon, "https://") {
		direct = icon
	}
	named := ""
	if icon != "" && direct == "" {
		named = resolveIcon(icon)
	}

	// Serialize cache-miss crawls so 53 concurrent <img> requests never stampede upstream sites.
	s.favMu.Lock()
	defer s.favMu.Unlock()
	res, ok := s.fav.ForURL(found.Href, direct, named)
	if !ok {
		return nil, "", false
	}
	return res.Data, res.MIME, true
}
