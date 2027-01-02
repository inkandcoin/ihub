package capsule

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"html"
	"io"
	"mime"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/inkandcoin/ihub/internal/config"
)

// Meta holds the declared (user-edited) overlay fields and optional marketplace
// provenance for one capsule relpath.
// Declared fields never create or hide a capsule on disk; Disabled only hides it from launchers.
type Meta struct {
	Title       string `json:"title,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Description string `json:"description,omitempty"`
	Order       *int   `json:"order,omitempty"`
	Disabled    bool   `json:"disabled,omitempty"`
	Repo        string `json:"repo,omitempty"`
	Asset       string `json:"asset,omitempty"`
	Version     string `json:"version,omitempty"`
	SHA256      string `json:"sha256,omitempty"`
}

type metaDisk struct {
	Version int             `json:"version"`
	Items   map[string]Meta `json:"items"`
}

// MetaStore persists declared metadata and disabled flags in state/capsules.json.
type MetaStore struct {
	mu    sync.Mutex
	path  string
	cache map[string]scrapeCache
}

type scrapeCache struct {
	mtime  int64
	size   int64
	title  string
	icon   string
	desc   string
	titles map[string]string
	descs  map[string]string
}

// NewMetaStore creates a metadata store backed by path (typically state/capsules.json).
func NewMetaStore(path string) *MetaStore {
	return &MetaStore{path: path, cache: map[string]scrapeCache{}}
}

func (m *MetaStore) readLocked() map[string]Meta {
	raw, err := os.ReadFile(m.path)
	if err != nil {
		return map[string]Meta{}
	}
	var disk metaDisk
	if json.Unmarshal(raw, &disk) != nil || disk.Items == nil {
		return map[string]Meta{}
	}
	return disk.Items
}

func (m *MetaStore) writeLocked(items map[string]Meta) error {
	disk := metaDisk{Version: 1, Items: items}
	if len(items) == 0 {
		disk.Items = map[string]Meta{}
	}
	raw, err := json.MarshalIndent(disk, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(m.path), 0o755); err != nil {
		return err
	}
	return config.WriteFileAtomic(m.path, append(raw, '\n'), 0o644)
}

// All returns a copy of all stored entries.
func (m *MetaStore) All() map[string]Meta {
	m.mu.Lock()
	defer m.mu.Unlock()
	src := m.readLocked()
	out := make(map[string]Meta, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

// GetEntry returns the stored metadata for rel (zero value when unset).
func (m *MetaStore) GetEntry(rel string) Meta {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.readLocked()[filepath.ToSlash(rel)]
}

// Set updates (or deletes when meta is empty) the entry for rel.
func (m *MetaStore) Set(rel string, meta Meta) error {
	rel = filepath.ToSlash(rel)
	m.mu.Lock()
	defer m.mu.Unlock()
	items := m.readLocked()
	if meta == (Meta{}) {
		delete(items, rel)
	} else {
		items[rel] = meta
	}
	return m.writeLocked(items)
}

// Prune removes metadata entries whose capsule file no longer exists; returns removed count.
func (m *MetaStore) Prune(valid map[string]bool) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	items := m.readLocked()
	removed := 0
	for k := range items {
		if !valid[k] {
			delete(items, k)
			removed++
		}
	}
	if removed == 0 {
		return 0, nil
	}
	return removed, m.writeLocked(items)
}

// ValidateIcon accepts an emoji/short label, https/http image URL, or inlined data:image/ URI.
func ValidateIcon(icon string) error {
	icon = strings.TrimSpace(icon)
	if icon == "" {
		return nil
	}
	if strings.HasPrefix(icon, "data:image/") {
		if len(icon) > 160*1024 {
			return errors.New("data image icon too large (max 120 KiB)")
		}
		return nil
	}
	if strings.Contains(icon, ":") {
		u, err := url.Parse(icon)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			return errors.New("icon URL must use https://, http:// or data:image/")
		}
		return nil
	}
	if utf8.RuneCountInString(icon) > 24 || strings.ContainsAny(icon, "\r\n<>") {
		return errors.New("icon label must be 24 characters or fewer")
	}
	return nil
}

// SanitizeImportName reduces an uploaded filename to one safe path segment ending in .html/.htm.
func SanitizeImportName(raw string) (string, error) {
	raw = strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	name := path.Base(raw)
	name = strings.TrimLeft(name, ".")
	for _, r := range name {
		if r < 32 {
			name = strings.ReplaceAll(name, string(r), "")
		}
	}
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." {
		return "", errors.New("invalid capsule filename")
	}
	ext := strings.ToLower(filepath.Ext(name))
	if ext != ".html" && ext != ".htm" {
		if ext != "" {
			name = strings.TrimSuffix(name, filepath.Ext(name))
		}
		name += ".html"
	}
	return name, nil
}

var (
	titleRe = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	linkRe  = regexp.MustCompile(`(?is)<link\b[^>]*>`)
	metaRe  = regexp.MustCompile(`(?is)<meta\b[^>]*>`)
	relIcon = regexp.MustCompile(`(?is)\brel\s*=\s*["'][^"']*icon[^"']*["']`)
	attrRe  = regexp.MustCompile(`(?is)\b([a-z:-]+)\s*=\s*("([^"]*)"|'([^']*)')`)
)

func attrValue(tag, want string) string {
	for _, m := range attrRe.FindAllStringSubmatch(tag, -1) {
		if strings.ToLower(m[1]) == want {
			if m[3] != "" {
				return m[3]
			}
			return m[4]
		}
	}
	return ""
}

func metaContent(head, key, val string) string {
	for _, m := range metaRe.FindAllString(head, -1) {
		if strings.EqualFold(attrValue(m, key), val) {
			return html.UnescapeString(strings.TrimSpace(attrValue(m, "content")))
		}
	}
	return ""
}

// Scrape extracts <title>/og:title, favicon and description from a capsule entry (first 64 KiB,
// cached by mtime+size). Relative favicon files inside the library (<=64 KiB) are inlined as data: URIs.
// Optional localized titles use <meta name="ihub-capsule-title" lang="en|zh-CN" content="...">;
// when locale is supplied the best matching localized title wins over <title>.
func (m *MetaStore) Scrape(s *Store, rel string, locale ...string) (title, icon, desc string) {
	target, err := s.ResolveSafe(rel)
	if err != nil {
		return "", "", ""
	}
	st, err := os.Stat(target)
	if err != nil || st.IsDir() {
		return "", "", ""
	}
	loc := ""
	if len(locale) > 0 {
		loc = locale[0]
	}

	m.mu.Lock()
	if c, ok := m.cache[target]; ok && c.mtime == st.ModTime().UnixNano() && c.size == st.Size() {
		m.mu.Unlock()
		return pickLocalizedText(c.titles, c.title, loc), c.icon, pickLocalizedText(c.descs, c.desc, loc)
	}
	m.mu.Unlock()

	var titles, descs map[string]string
	title, icon, desc, titles, descs = scrapeFile(s, target)
	m.mu.Lock()
	if len(m.cache) > 512 {
		m.cache = map[string]scrapeCache{}
	}
	m.cache[target] = scrapeCache{mtime: st.ModTime().UnixNano(), size: st.Size(), title: title, icon: icon, desc: desc, titles: titles, descs: descs}
	m.mu.Unlock()
	return pickLocalizedText(titles, title, loc), icon, pickLocalizedText(descs, desc, loc)
}

func pickLocalizedText(titles map[string]string, fallback, locale string) string {
	if len(titles) == 0 {
		return fallback
	}
	loc := strings.ToLower(strings.TrimSpace(locale))
	if loc == "" {
		return fallback
	}
	{
		for k, v := range titles {
			if strings.ToLower(strings.TrimSpace(k)) == loc && strings.TrimSpace(v) != "" {
				return v
			}
		}
		primary := loc
		if i := strings.IndexByte(primary, '-'); i > 0 {
			primary = primary[:i]
		}
		for k, v := range titles {
			kl := strings.ToLower(strings.TrimSpace(k))
			if (kl == primary || strings.HasPrefix(kl, primary+"-")) && strings.TrimSpace(v) != "" {
				return v
			}
		}
	}
	for _, k := range []string{"en", "en-us"} {
		if v, ok := titles[k]; ok && strings.TrimSpace(v) != "" {
			return v
		}
	}
	if strings.TrimSpace(fallback) != "" {
		return fallback
	}
	for _, v := range titles {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func scrapeFile(s *Store, target string) (string, string, string, map[string]string, map[string]string) {
	f, err := os.Open(target)
	if err != nil {
		return "", "", "", nil, nil
	}
	defer f.Close()
	raw, _ := io.ReadAll(io.LimitReader(f, 64*1024))
	head := strings.ToValidUTF8(string(raw), "")

	title := ""
	if tm := titleRe.FindStringSubmatch(head); tm != nil {
		title = html.UnescapeString(strings.TrimSpace(tm[1]))
	}
	if title == "" {
		title = metaContent(head, "property", "og:title")
	}
	if title == "" {
		title = metaContent(head, "name", "application-name")
	}
	titles := map[string]string{}
	descs := map[string]string{}
	for _, tag := range metaRe.FindAllString(head, -1) {
		name := strings.ToLower(strings.TrimSpace(attrValue(tag, "name")))
		if name != "ihub-capsule-title" && name != "ihub-capsule-description" {
			continue
		}
		content := html.UnescapeString(strings.TrimSpace(attrValue(tag, "content")))
		lang := strings.TrimSpace(attrValue(tag, "lang"))
		if content == "" || lang == "" {
			continue
		}
		if name == "ihub-capsule-title" {
			titles[lang] = content
		} else {
			descs[lang] = content
		}
	}
	desc := metaContent(head, "name", "description")
	if desc == "" {
		desc = metaContent(head, "property", "og:description")
	}

	icon := ""
	for _, tag := range linkRe.FindAllString(head, -1) {
		if relIcon.MatchString(tag) && attrValue(tag, "href") != "" {
			href := html.UnescapeString(strings.TrimSpace(attrValue(tag, "href")))
			if strings.HasPrefix(href, "data:image/") || strings.HasPrefix(href, "https://") {
				icon = href
			} else if !strings.Contains(href, ":") && !strings.HasPrefix(href, "//") {
				icon = inlineLocalIcon(s, target, href)
			}
			if icon != "" {
				break
			}
		}
	}
	return title, icon, desc, titles, descs
}

func inlineLocalIcon(s *Store, entryPath, href string) string {
	p := strings.TrimSpace(strings.SplitN(href, "?", 2)[0])
	p = strings.TrimPrefix(p, "./")
	relToRoot := p
	if strings.HasPrefix(p, "/capsules/") {
		relToRoot = strings.TrimPrefix(p, "/capsules/")
	} else if strings.HasPrefix(p, "/") {
		return ""
	} else if dirRel, err := filepath.Rel(s.Root(), filepath.Dir(entryPath)); err == nil && dirRel != "." {
		relToRoot = filepath.ToSlash(filepath.Join(dirRel, p))
	}
	relToRoot = strings.TrimPrefix(filepath.ToSlash(relToRoot), "./")
	if strings.Contains(relToRoot, "..") || strings.HasPrefix(relToRoot, ".") {
		return ""
	}
	full, err := s.ResolveSafe(relToRoot)
	if err != nil || strings.HasPrefix(relToRoot, ".") {
		return ""
	}
	st, err := os.Stat(full)
	if err != nil || st.IsDir() || st.Size() <= 0 || st.Size() > 64*1024 {
		return ""
	}
	data, err := os.ReadFile(full)
	if err != nil {
		return ""
	}
	ct := mime.TypeByExtension(strings.ToLower(filepath.Ext(full)))
	if ct == "" {
		return ""
	}
	return "data:" + ct + ";base64," + base64.StdEncoding.EncodeToString(data)
}
