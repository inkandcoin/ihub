package rss

import (
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/favicon"
	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

const (
	defaultRefresh = 900
	maxItems       = 20
	defaultItems   = 5
	cacheFloor     = 120
	failTTL        = 120
	maxBytes       = 2 * 1024 * 1024
)

type feedSpec struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	URL     string `json:"url"`
	Enabled bool   `json:"enabled"`
	Limit   int    `json:"limit"`
}

type rssConfig struct {
	Refresh int        `json:"refresh"`
	Feeds   []feedSpec `json:"feeds"`
}

type feedItem struct {
	Title       string  `json:"title"`
	Href        string  `json:"href"`
	PublishedAt float64 `json:"published_at,omitempty"`
}

type feedResult struct {
	OK        bool       `json:"ok"`
	Title     string     `json:"title,omitempty"`
	Site      string     `json:"site,omitempty"`
	Icon      string     `json:"icon,omitempty"`
	Items     []feedItem `json:"items,omitempty"`
	FetchedAt float64    `json:"fetched_at,omitempty"`
	ErrMsg    string     `json:"err_msg,omitempty"`
	ErrHint   string     `json:"err_hint,omitempty"`
}

type cacheSlot struct {
	At     float64    `json:"at"`
	TTL    int        `json:"ttl"`
	Result feedResult `json:"result"`
}

var feedIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,47}$`)

func configPath() string { return kit.DataPath("rss", "rss.json") }

func validURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != ""
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return raw
	}
	return strings.TrimPrefix(u.Hostname(), "www.")
}

func slugifyURL(raw string, taken map[string]bool) string {
	base := strings.Trim(regexp.MustCompile(`[^a-z0-9]+`).ReplaceAllString(strings.ToLower(hostOf(raw)), "-"), "-")
	if base == "" {
		base = "feed"
	}
	if len(base) > 40 {
		base = base[:40]
	}
	candidate := base
	for n := 2; taken[candidate]; n++ {
		candidate = base + "-" + strconv.Itoa(n)
	}
	return candidate
}

func loadConfig() rssConfig {
	cfg := rssConfig{Refresh: defaultRefresh, Feeds: []feedSpec{}}
	raw, err := os.ReadFile(configPath())
	if err != nil {
		return cfg
	}
	var doc struct {
		Refresh any              `json:"refresh"`
		Feeds   []map[string]any `json:"feeds"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return cfg
	}
	if n, ok := toInt(doc.Refresh); ok && n >= 60 && n <= 86400 {
		cfg.Refresh = n
	}
	seen := map[string]bool{}
	for _, item := range doc.Feeds {
		u := strings.TrimSpace(toString(item["url"]))
		if !validURL(u) {
			continue
		}
		id := strings.ToLower(strings.TrimSpace(toString(item["id"])))
		if !feedIDRe.MatchString(id) {
			id = slugifyURL(u, seen)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		title := strings.TrimSpace(toString(item["title"]))
		if title == "" {
			title = hostOf(u)
		}
		limit := defaultItems
		if n, ok := toInt(item["limit"]); ok && n >= 1 && n <= maxItems {
			limit = n
		}
		enabled := true
		if b, ok := item["enabled"].(bool); ok {
			enabled = b
		}
		cfg.Feeds = append(cfg.Feeds, feedSpec{ID: id, Title: clipStr(title, 24), URL: u, Enabled: enabled, Limit: limit})
	}
	return cfg
}

func writeConfig(cfg rssConfig) error {
	if cfg.Feeds == nil {
		cfg.Feeds = []feedSpec{}
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(configPath(), append(raw, '\n'), 0o644)
}

// ---------------------------------------------------------------- XML parsing

type xmlNode struct {
	local    string
	attrs    []xml.Attr
	children []*xmlNode
	text     strings.Builder
}

func parseXML(data []byte) (*xmlNode, error) {
	dec := xml.NewDecoder(strings.NewReader(string(data)))
	dec.CharsetReader = func(charset string, input io.Reader) (io.Reader, error) {
		cs := strings.ToLower(strings.TrimSpace(charset))
		if cs == "utf-8" || cs == "us-ascii" || cs == "ascii" {
			return input, nil
		}
		if cs == "iso-8859-1" || cs == "latin1" || cs == "windows-1252" {
			raw, err := io.ReadAll(input)
			if err != nil {
				return nil, err
			}
			var sb strings.Builder
			for _, b := range raw {
				if cs == "windows-1252" && b >= 0x80 && b <= 0x9F {
					r := cp1252Runes[b-0x80]
					sb.WriteRune(r)
				} else {
					sb.WriteRune(rune(b))
				}
			}
			return strings.NewReader(sb.String()), nil
		}
		return nil, errors.New("unsupported charset: " + charset)
	}
	var root *xmlNode
	var stack []*xmlNode
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			n := &xmlNode{local: strings.ToLower(t.Name.Local), attrs: t.Attr}
			if len(stack) > 0 {
				parent := stack[len(stack)-1]
				parent.children = append(parent.children, n)
			} else if root == nil {
				root = n
			}
			stack = append(stack, n)
		case xml.EndElement:
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		case xml.CharData:
			if len(stack) > 0 {
				stack[len(stack)-1].text.Write([]byte(t))
			}
		}
	}
	if root == nil {
		return nil, errors.New("empty XML document")
	}
	return root, nil
}

var cp1252Runes = [32]rune{
	'€', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', 0xFFFD, 'Ž', 0xFFFD, 0xFFFD,
	0xFFFD, '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', 0xFFFD, 'ž', 'Ÿ',
}

func (n *xmlNode) allText() string {
	if n == nil {
		return ""
	}
	return collectText(n)
}

func collectText(n *xmlNode) string {
	var sb strings.Builder
	sb.WriteString(n.text.String())
	for _, c := range n.children {
		sb.WriteString(collectText(c))
	}
	return sb.String()
}

func child(n *xmlNode, names ...string) *xmlNode {
	if n == nil {
		return nil
	}
	for _, k := range n.children {
		for _, name := range names {
			if k.local == name {
				return k
			}
		}
	}
	return nil
}

func childText(n *xmlNode, names ...string) string {
	if c := child(n, names...); c != nil {
		return strings.TrimSpace(c.allText())
	}
	return ""
}

func atomLink(n *xmlNode) string {
	if n == nil {
		return ""
	}
	fallback := ""
	for _, k := range n.children {
		if k.local != "link" {
			continue
		}
		href := ""
		rel := "alternate"
		for _, a := range k.attrs {
			if a.Name.Local == "href" {
				href = strings.TrimSpace(a.Value)
			}
			if a.Name.Local == "rel" && strings.TrimSpace(a.Value) != "" {
				rel = strings.ToLower(strings.TrimSpace(a.Value))
			}
		}
		if href == "" {
			continue
		}
		if rel == "alternate" {
			return href
		}
		if fallback == "" {
			fallback = href
		}
	}
	return fallback
}

func itemLink(n *xmlNode) string {
	if s := childText(n, "link"); s != "" {
		return s
	}
	if s := atomLink(n); s != "" {
		return s
	}
	if g := child(n, "guid", "id"); g != nil {
		isPerma := true
		for _, a := range g.attrs {
			if a.Name.Local == "isPermaLink" && strings.ToLower(strings.TrimSpace(a.Value)) == "false" {
				isPerma = false
			}
		}
		if isPerma {
			return strings.TrimSpace(g.allText())
		}
	}
	return ""
}

func parseDate(raw string) float64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	if t, err := mail.ParseDate(raw); err == nil {
		return float64(t.Unix())
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05-07:00", "2006-01-02 15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, raw); err == nil {
			return float64(t.Unix())
		}
	}
	return 0
}

var (
	tagStripRe = regexp.MustCompile(`<[^>]+>`)
	wsRe       = regexp.MustCompile(`\s+`)
)

func plainText(s string, limit int) string {
	s = html.UnescapeString(tagStripRe.ReplaceAllString(s, ""))
	s = strings.TrimSpace(wsRe.ReplaceAllString(s, " "))
	if limit > 0 {
		r := []rune(s)
		if len(r) > limit {
			s = string(r[:max(0, limit-1)]) + "…"
		}
	}
	return s
}

func findFirst(root *xmlNode, match func(*xmlNode) bool) *xmlNode {
	if root == nil {
		return nil
	}
	if match(root) {
		return root
	}
	for _, c := range root.children {
		if found := findFirst(c, match); found != nil {
			return found
		}
	}
	return nil
}

func collectItems(root *xmlNode, out *[]*xmlNode) {
	if root == nil {
		return
	}
	if root.local == "item" || root.local == "entry" {
		*out = append(*out, root)
	}
	for _, c := range root.children {
		collectItems(c, out)
	}
}

func parseFeed(raw []byte, locale string) (string, string, string, []feedItem, error) {
	root, err := parseXML(raw)
	if err != nil {
		return "", "", "", nil, err
	}
	channel := findFirst(root, func(n *xmlNode) bool { return n.local == "channel" || n.local == "feed" })
	if channel == nil {
		channel = root
	}
	title := plainText(childText(channel, "title"), 60)
	site := childText(channel, "link")
	if site == "" {
		site = atomLink(channel)
	}
	icon := ""
	if img := child(channel, "image"); img != nil {
		icon = childText(img, "url")
	}
	if icon == "" {
		icon = childText(channel, "icon", "logo")
	}
	icon = strings.TrimSpace(icon)
	if icon != "" && !validURL(icon) {
		// Feed icons sometimes use relative URLs — resolve against site if possible.
		if base, err := url.Parse(site); err == nil {
			if ref, err2 := url.Parse(icon); err2 == nil {
				abs := base.ResolveReference(ref).String()
				if validURL(abs) {
					icon = abs
				} else {
					icon = ""
				}
			}
		} else {
			icon = ""
		}
	}

	els := []*xmlNode{}
	collectItems(root, &els)
	items := []feedItem{}
	for _, el := range els {
		titleText := plainText(childText(el, "title"), 120)
		link := strings.TrimSpace(itemLink(el))
		published := parseDate(childText(el, "pubdate", "published", "updated", "date", "created"))
		if titleText == "" && link == "" {
			continue
		}
		if titleText == "" {
			titleText = "(untitled)"
			if kit.IsZh(locale) {
				titleText = "(无标题)"
			}
		}
		items = append(items, feedItem{Title: titleText, Href: link, PublishedAt: published})
	}
	if anyDate(items) {
		sort.SliceStable(items, func(i, j int) bool {
			return items[i].PublishedAt > items[j].PublishedAt
		})
	}
	return title, strings.TrimSpace(site), icon, items, nil
}

func anyDate(items []feedItem) bool {
	for _, it := range items {
		if it.PublishedAt > 0 {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- cache & fetch

var (
	feedCacheMu  sync.Mutex
	feedCache    = map[string]cacheSlot{}
	cacheLoaded  bool
	faviconStore *favicon.Store
)

func cacheFile() string { return filepath.Join(kit.CacheDir(), "feed-cache.json") }

func loadFeedCacheLocked() {
	if cacheLoaded {
		return
	}
	cacheLoaded = true
	if raw, err := os.ReadFile(cacheFile()); err == nil {
		_ = json.Unmarshal(raw, &feedCache)
	}
}

func saveFeedCacheLocked() {
	if raw, err := json.Marshal(feedCache); err == nil {
		_ = config.WriteFileAtomic(cacheFile(), raw, 0o644)
	}
}

func peekCache(id string) (feedResult, bool) {
	feedCacheMu.Lock()
	defer feedCacheMu.Unlock()
	loadFeedCacheLocked()
	slot, ok := feedCache[id]
	if !ok {
		return feedResult{}, false
	}
	return slot.Result, true
}

func fetchFeed(rawURL string, locale string) feedResult {
	now := float64(time.Now().Unix())
	zh := kit.IsZh(locale)
	pick := func(a, b string) string {
		if zh {
			return a
		}
		return b
	}
	if !validURL(rawURL) {
		return feedResult{OK: false, ErrMsg: pick("订阅地址不是有效的 http(s) 链接", "Feed URL must be http(s)"), ErrHint: pick("检查地址拼写", "Check the URL")}
	}
	req, _ := http.NewRequest(http.MethodGet, rawURL, nil)
	req.Header.Set("User-Agent", "ihub/0.1 (local RSS reader)")
	req.Header.Set("Accept", "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1")
	resp, err := kit.DirectClient(8 * time.Second).Do(req)
	if err != nil {
		return feedResult{
			OK:      false,
			ErrMsg:  pick("暂时连不上订阅源", "Cannot reach the feed right now"),
			ErrHint: pick("确认地址能打开（浏览器里先试一次），或稍后重试", "Check that the address opens (try it in a browser first), or retry later"),
		}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		msg := fmt.Sprintf("源返回 HTTP %d", resp.StatusCode)
		if !zh {
			msg = fmt.Sprintf("The feed returned HTTP %d", resp.StatusCode)
		}
		hint := pick(
			"确认这个地址是订阅本身（不是网站首页）；有的站把 RSS 放在 /feed 或 /rss.xml",
			"Make sure this address is the feed itself (not the site home page); some sites publish RSS at /feed or /rss.xml",
		)
		return feedResult{OK: false, ErrMsg: msg, ErrHint: hint}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil || len(body) > maxBytes {
		return feedResult{OK: false, ErrMsg: pick("订阅内容过大或读取失败", "Feed response too large or unreadable")}
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return feedResult{OK: false, ErrMsg: pick("源返回了空内容", "The feed returned an empty body")}
	}
	title, site, icon, items, err := parseFeed(body, locale)
	if err != nil {
		msg := pick("返回的不是订阅格式（XML 解析失败）", "The response is not a feed (XML parse failed)")
		return feedResult{OK: false, ErrMsg: msg, ErrHint: err.Error()}
	}
	if len(items) == 0 {
		return feedResult{OK: false, ErrMsg: pick("解析出来了，但一条条目都没有", "It parsed, but there is not a single entry")}
	}
	return feedResult{OK: true, Title: title, Site: site, Icon: icon, Items: items, FetchedAt: now}
}

func cachedFeed(feed feedSpec, force bool, locale string) feedResult {
	ttl := loadConfig().Refresh
	if ttl < cacheFloor {
		ttl = cacheFloor
	}
	now := float64(time.Now().Unix())

	feedCacheMu.Lock()
	loadFeedCacheLocked()
	slot, hit := feedCache[feed.ID]
	feedCacheMu.Unlock()

	if hit && !force && now-slot.At < float64(slot.TTL) {
		return slot.Result
	}
	result := fetchFeed(feed.URL, locale)
	useTTL := ttl
	if !result.OK {
		useTTL = minInt(ttl, failTTL)
	}

	feedCacheMu.Lock()
	loadFeedCacheLocked()
	// Do not overwrite a fresher concurrent fetch.
	if cur, ok := feedCache[feed.ID]; !ok || cur.At <= slot.At || force {
		feedCache[feed.ID] = cacheSlot{At: now, TTL: useTTL, Result: result}
		saveFeedCacheLocked()
	}
	res := feedCache[feed.ID].Result
	feedCacheMu.Unlock()
	return res
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// ---------------------------------------------------------------- cells & API

func buildCells(locale string) []kit.Cell {
	cfg := loadConfig()
	cells := make([]kit.Cell, 0, len(cfg.Feeds))
	type slotCell struct {
		idx  int
		cell kit.Cell
	}
	jobs := make([]slotCell, 0, len(cfg.Feeds))
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for idx, feed := range cfg.Feeds {
		if !feed.Enabled {
			continue
		}
		wg.Add(1)
		go func(idx int, f feedSpec) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			res := cachedFeed(f, false, locale)
			title := f.Title
			if len([]rune(title)) > 16 {
				title = string([]rune(title)[:16])
			}
			href := res.Site
			if href == "" {
				href = kit.SafeURL(f.URL)
			}
			upd := int64(res.FetchedAt)
			if upd <= 0 {
				upd = time.Now().Unix()
			}
			cell := kit.Cell{
				ID:         "rss." + f.ID,
				Title:      title,
				Status:     "ok",
				Order:      100 + idx,
				Zone:       "status",
				Source:     "rss:" + kit.SafeURL(f.URL),
				StaleAfter: maxInt(1800, cfg.Refresh*2),
				Href:       href,
				Icon:       "/api/rss/favicon/" + f.ID,
				UpdatedAt:  upd,
			}
			if res.OK {
				if len(res.Items) > 0 {
					first := kit.Clip(res.Items[0].Title, 36)
					if kit.IsZh(locale) {
						cell.Summary = fmt.Sprintf("%d 条 · %s", len(res.Items), first)
					} else {
						cell.Summary = fmt.Sprintf("items: %d · %s", len(res.Items), first)
					}
				} else if kit.IsZh(locale) {
					cell.Summary = "这个源没有条目"
				} else {
					cell.Summary = "This feed has no items"
				}
				limit := f.Limit
				if limit > defaultItems {
					limit = defaultItems // wall card detail cap (DETAIL_LIMIT = 5)
				}
				if limit > len(res.Items) {
					limit = len(res.Items)
				}
				detail := []kit.DetailItem{}
				for i := 0; i < limit; i++ {
					item := res.Items[i]
					text := ""
					when := ""
					if item.PublishedAt > 0 {
						when = kit.WhenText(item.PublishedAt, locale)
					}
					if when != "" {
						text = when + " · " + kit.Clip(item.Title, 46)
					} else {
						text = kit.Clip(item.Title, 52)
					}
					detail = append(detail, kit.DetailItem{Text: text, Href: item.Href})
				}
				cell.Detail = detail
			} else {
				cell.Status = "warn"
				msg := res.ErrMsg
				if msg == "" {
					msg = "unreadable"
				}
				hint := res.ErrHint
				cell.Summary = kit.Clip(msg, 80)
				cell.SourceError = &kit.SourceError{Message: msg, Hint: hint}
			}
			mu.Lock()
			jobs = append(jobs, slotCell{idx: idx, cell: cell})
			mu.Unlock()
		}(idx, feed)
	}
	wg.Wait()
	sort.Slice(jobs, func(i, j int) bool { return jobs[i].idx < jobs[j].idx })
	for _, j := range jobs {
		cells = append(cells, j.cell)
	}
	return cells
}

func feedView(f feedSpec, live bool, locale string) map[string]any {
	var res feedResult
	if live {
		res = cachedFeed(f, false, locale)
	} else if r, ok := peekCache(f.ID); ok {
		res = r
	}
	count := 0
	var fetchedAt any
	var errObj any
	if res.OK {
		count = len(res.Items)
		if res.FetchedAt > 0 {
			fetchedAt = time.Unix(int64(res.FetchedAt), 0).In(time.Local).Format(time.RFC3339)
		}
	} else if res.ErrMsg != "" {
		errObj = map[string]string{"message": res.ErrMsg, "hint": res.ErrHint}
	}
	title := f.Title
	if title == "" && res.Title != "" {
		title = res.Title
	}
	return map[string]any{
		"id": f.ID, "title": title, "url": f.URL, "enabled": f.Enabled, "limit": f.Limit,
		"items": count, "site": res.Site, "fetched_at": fetchedAt, "error": errObj,
	}
}

func findFeed(id string) (feedSpec, bool) {
	for _, f := range loadConfig().Feeds {
		if f.ID == id {
			return f, true
		}
	}
	return feedSpec{}, false
}

func asBool(v any, def bool) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	if v == nil {
		return def
	}
	s := strings.ToLower(strings.TrimSpace(toString(v)))
	if s == "" {
		return def
	}
	return !(s == "0" || s == "false" || s == "no" || s == "off")
}

func NewHandler() http.Handler {
	favDir := filepath.Join(kit.ConfigRoot(), "cache", "favicons")
	favicon.MigrateDir(favDir, filepath.Join(kit.ConfigRoot(), "favicons"))
	faviconStore = favicon.NewStore(favDir)
	mux := http.NewServeMux()

	mux.HandleFunc("GET /tile/cells", func(w http.ResponseWriter, r *http.Request) {
		kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": buildCells(kit.Locale(r))})
	})

	mux.HandleFunc("GET /api/rss", func(w http.ResponseWriter, r *http.Request) {
		locale := kit.Locale(r)
		cfg := loadConfig()
		live := asBool(r.URL.Query().Get("live"), true)
		views := make([]map[string]any, len(cfg.Feeds))
		var wg sync.WaitGroup
		sem := make(chan struct{}, 4)
		for i, f := range cfg.Feeds {
			wg.Add(1)
			go func(idx int, feed feedSpec) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				views[idx] = feedView(feed, live, locale)
			}(i, f)
		}
		wg.Wait()
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok": true, "feeds": views, "total": len(views),
			"refresh": cfg.Refresh, "config_path": configPath(), "live": live,
		})
	})

	mux.HandleFunc("POST /api/rss/feeds", func(w http.ResponseWriter, r *http.Request) {
		locale := kit.Locale(r)
		zh := kit.IsZh(locale)
		var body map[string]any
		if !kit.DecodeJSON(w, r, &body) {
			return
		}
		u := strings.TrimSpace(toString(body["url"]))
		if !validURL(u) {
			msg := "invalid feed URL: " + u
			if zh {
				msg = "无效的订阅地址：" + u
			}
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg})
			return
		}
		cfg := loadConfig()
		taken := map[string]bool{}
		for _, f := range cfg.Feeds {
			taken[f.ID] = true
		}
		fid := strings.ToLower(strings.TrimSpace(toString(body["id"])))
		if fid != "" {
			if !feedIDRe.MatchString(fid) {
				kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid feed id: " + fid})
				return
			}
		} else {
			fid = slugifyURL(u, taken)
		}
		var existing *feedSpec
		for i := range cfg.Feeds {
			if cfg.Feeds[i].ID == fid {
				existing = &cfg.Feeds[i]
				break
			}
		}
		title := strings.TrimSpace(toString(body["title"]))
		if title == "" && existing != nil {
			title = existing.Title
		}
		limit := defaultItems
		if existing != nil {
			limit = existing.Limit
		}
		if rawL := body["limit"]; rawL != nil && toString(rawL) != "" {
			n, ok := toInt(rawL)
			if !ok || n < 1 || n > maxItems {
				kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "limit must be between 1 and 20"})
				return
			}
			limit = n
		}
		en := true
		if existing != nil {
			en = existing.Enabled
		}
		en = asBool(body["enabled"], en)
		feed := feedSpec{ID: fid, Title: clipStr(firstNonEmpty(title, hostOf(u)), 24), URL: u, Enabled: en, Limit: limit}

		updated := false
		for i := range cfg.Feeds {
			if cfg.Feeds[i].ID == fid {
				cfg.Feeds[i] = feed
				updated = true
				break
			}
		}
		if !updated {
			cfg.Feeds = append(cfg.Feeds, feed)
		}
		if err := writeConfig(cfg); err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		cachedFeed(feed, true, locale)
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "saved": true, "feed": feedView(feed, false, locale)})
	})

	mux.HandleFunc("DELETE /api/rss/feeds/{feed_id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("feed_id")
		cfg := loadConfig()
		kept := []feedSpec{}
		removed := false
		for _, f := range cfg.Feeds {
			if f.ID == id {
				removed = true
				continue
			}
			kept = append(kept, f)
		}
		if !removed {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "feed not found"})
			return
		}
		cfg.Feeds = kept
		if err := writeConfig(cfg); err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		feedCacheMu.Lock()
		delete(feedCache, id)
		saveFeedCacheLocked()
		feedCacheMu.Unlock()
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": true, "id": id})
	})

	mux.HandleFunc("POST /api/rss/feeds/{feed_id}/refresh", func(w http.ResponseWriter, r *http.Request) {
		feed, ok := findFeed(r.PathValue("feed_id"))
		if !ok {
			kit.WriteJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "feed not found"})
			return
		}
		cachedFeed(feed, true, kit.Locale(r))
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "feed": feedView(feed, false, kit.Locale(r))})
	})

	mux.HandleFunc("GET /api/rss/favicon/{feed_id}", func(w http.ResponseWriter, r *http.Request) {
		feed, ok := findFeed(r.PathValue("feed_id"))
		if !ok {
			http.NotFound(w, r)
			return
		}
		cached, _ := peekCache(feed.ID)
		siteURL := strings.TrimSpace(cached.Site)
		if siteURL == "" {
			siteURL = feed.URL
		}
		res, ok := faviconStore.ForURL(siteURL, strings.TrimSpace(cached.Icon), "")
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", res.MIME)
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(res.Data)
	})

	mux.HandleFunc("GET /api/rss/items", func(w http.ResponseWriter, r *http.Request) {
		locale := kit.Locale(r)
		feedID := r.URL.Query().Get("feed_id")
		feed, ok := findFeed(feedID)
		if !ok {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "feed_id is required or feed not found"})
			return
		}
		count := feed.Limit
		if lim := strings.TrimSpace(r.URL.Query().Get("limit")); lim != "" {
			n, err := strconv.Atoi(lim)
			if err != nil || n < 1 || n > maxItems {
				kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "limit must be between 1 and 20"})
				return
			}
			count = n
		}
		res := cachedFeed(feed, false, locale)
		if !res.OK {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": res.ErrMsg, "hint": res.ErrHint})
			return
		}
		items := []map[string]any{}
		for i, it := range res.Items {
			if i >= count {
				break
			}
			var pubISO any
			when := ""
			if it.PublishedAt > 0 {
				pubISO = time.Unix(int64(it.PublishedAt), 0).In(time.Local).Format(time.RFC3339)
				when = kit.WhenText(it.PublishedAt, locale)
			}
			items = append(items, map[string]any{
				"title": it.Title, "href": it.Href, "published_at": pubISO, "published_text": when,
			})
		}
		title := res.Title
		if title == "" {
			title = feed.Title
		}
		var fetchedAt any
		if res.FetchedAt > 0 {
			fetchedAt = time.Unix(int64(res.FetchedAt), 0).In(time.Local).Format(time.RFC3339)
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok": true, "feed": feed.ID, "title": title, "site": res.Site, "fetched_at": fetchedAt, "items": items,
		})
	})

	return mux
}

func toString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		return i, err == nil
	}
	return 0, false
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func clipStr(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// Main serves the plugin as a standalone process on IHUB_LISTEN.
func Main() error {
	return kit.Run("rss", NewHandler())
}
