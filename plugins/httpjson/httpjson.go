package httpjson

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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
	kit "github.com/inkandcoin/ihub/internal/plugkit"
)

const (
	maxBytes     = 2 * 1024 * 1024
	defaultFresh = 300
	minFresh     = 15
)

type blockSpec struct {
	Label     string `json:"label"`
	Value     string `json:"value"`
	Tone      string `json:"tone,omitempty"`
	ValueOnly bool   `json:"valueOnly,omitempty"`
}

type cardSpec struct {
	ID         string            `json:"id"`
	Title      string            `json:"title"`
	URL        string            `json:"url"`
	Path       string            `json:"path"`
	Value      string            `json:"value"`
	Blocks     []blockSpec       `json:"blocks"`
	Detail     []string          `json:"detail"`
	Headers    map[string]string `json:"headers"`
	Refresh    int               `json:"refresh"`
	StaleAfter int               `json:"stale_after"`
	Zone       string            `json:"zone"`
	Span       string            `json:"span"`
	Order      int               `json:"order"`
}

type cardError struct {
	Code   string
	Detail string
}

func (e *cardError) Error() string { return e.Code + ": " + e.Detail }

func configRoot() string { return kit.ConfigRoot() }
func configPath() string { return kit.DataPath("httpjson", "httpjson.json") }
func envPath() string    { return filepath.Join(configRoot(), ".env") }

var slugBadChars = regexp.MustCompile(`[^a-z0-9._-]+`)

func slugify(raw, fallback string) string {
	s := strings.Trim(strings.TrimSpace(slugBadChars.ReplaceAllString(strings.ToLower(raw), "-")), "-.")
	if s != "" {
		return s
	}
	sum := sha1.Sum([]byte(strings.TrimSpace(raw)))
	return fallback + "-" + hex.EncodeToString(sum[:])[:6]
}

func cleanCard(raw map[string]any, index int) (cardSpec, error) {
	u := strings.TrimSpace(toStr(raw["url"]))
	if u == "" {
		return cardSpec{}, &cardError{"url", ""}
	}
	expanded, _ := url.Parse(expandEnv(u, readEnvMap()))
	if expanded == nil || (expanded.Scheme != "http" && expanded.Scheme != "https") {
		return cardSpec{}, &cardError{"url", u}
	}
	title := clipStr(strings.TrimSpace(toStr(raw["title"])), 16)
	id := slugify(firstNonEmpty(toStr(raw["id"]), title, u), "card")
	if title == "" {
		title = clipStr(id, 16)
	}

	blocks := []blockSpec{}
	if list, ok := raw["blocks"].([]any); ok {
		for _, item := range list {
			if len(blocks) >= 6 {
				break
			}
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			val := strings.TrimSpace(toStr(m["value"]))
			if val == "" {
				continue
			}
			b := blockSpec{Label: strings.TrimSpace(toStr(m["label"])), Value: val}
			if tone := toStr(m["tone"]); tone == "ok" || tone == "warn" || tone == "alert" {
				b.Tone = tone
			}
			if vo, ok := m["valueOnly"].(bool); ok && vo {
				b.ValueOnly = true
			}
			blocks = append(blocks, b)
		}
	}
	detail := []string{}
	if list, ok := raw["detail"].([]any); ok {
		for _, item := range list {
			s := strings.TrimSpace(toStr(item))
			if s != "" && len(detail) < 5 {
				detail = append(detail, s)
			}
		}
	}
	value := strings.TrimSpace(toStr(raw["value"]))
	if value == "" && len(blocks) == 0 {
		return cardSpec{}, &cardError{"empty", ""}
	}
	headers := map[string]string{}
	if hm, ok := raw["headers"].(map[string]any); ok {
		keys := []string{}
		for k := range hm {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if len(headers) >= 10 {
				break
			}
			if name := strings.TrimSpace(k); name != "" {
				headers[name] = strings.TrimSpace(toStr(hm[k]))
			}
		}
	}

	refresh := intFrom(raw["refresh"], defaultFresh)
	if refresh < minFresh {
		refresh = minFresh
	}
	if refresh > 86400 {
		refresh = 86400
	}
	staleAfter := intFrom(raw["stale_after"], maxInt(refresh*3, refresh+60))
	if staleAfter < 1 {
		staleAfter = maxInt(refresh*3, refresh+60)
	}
	zone := "status"
	if z := toStr(raw["zone"]); z == "todo" || z == "status" {
		zone = z
	}
	span := "md"
	switch toStr(raw["span"]) {
	case "sm", "md", "lg", "full":
		span = toStr(raw["span"])
	}
	order := index
	if o, ok := intStrict(raw["order"]); ok && o >= 0 {
		order = o
	}

	return cardSpec{
		ID: id, Title: title, URL: u, Path: strings.TrimSpace(toStr(raw["path"])),
		Value: value, Blocks: blocks, Detail: detail, Headers: headers,
		Refresh: refresh, StaleAfter: staleAfter, Zone: zone, Span: span, Order: order,
	}, nil
}

func cleanCards(raw any, strict bool) ([]cardSpec, []string, error) {
	out := []cardSpec{}
	notes := []string{}
	seen := map[string]bool{}
	list, _ := raw.([]any)
	for i, item := range list {
		m, ok := item.(map[string]any)
		if !ok {
			if strict {
				return nil, nil, &cardError{"url", fmt.Sprintf("cards[%d]", i)}
			}
			notes = append(notes, fmt.Sprintf("cards[%d]: not an object", i))
			continue
		}
		c, err := cleanCard(m, i)
		if err != nil {
			if strict {
				return nil, nil, err
			}
			notes = append(notes, err.Error())
			continue
		}
		if seen[c.ID] {
			if strict {
				return nil, nil, &cardError{"dup", c.ID}
			}
			notes = append(notes, "duplicate id "+c.ID)
			continue
		}
		seen[c.ID] = true
		out = append(out, c)
	}
	return out, notes, nil
}

func loadCards() ([]cardSpec, error) {
	raw, err := os.ReadFile(configPath())
	if err != nil {
		if os.IsNotExist(err) {
			return []cardSpec{}, nil
		}
		return []cardSpec{}, err
	}
	var doc struct {
		Cards []map[string]any `json:"cards"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return []cardSpec{}, nil
	}
	items := make([]any, len(doc.Cards))
	for i, m := range doc.Cards {
		items[i] = m
	}
	cards, _, err := cleanCards(items, false)
	return cards, err
}

func saveCards(cards []cardSpec) error {
	payload, err := json.MarshalIndent(map[string]any{"cards": cards}, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	return config.WriteFileAtomic(configPath(), payload, 0o644)
}

// ---------------------------------------------------------------- env (.env)

var envKeyRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var envVarRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)

func readEnvLines() []string {
	raw, err := os.ReadFile(envPath())
	if err != nil {
		return []string{}
	}
	text := strings.TrimRight(string(raw), "\n")
	if text == "" {
		return []string{}
	}
	return strings.Split(text, "\n")
}

func envLineKey(line string) string {
	t := strings.TrimSpace(line)
	if t == "" || strings.HasPrefix(t, "#") || !strings.Contains(t, "=") {
		return ""
	}
	k, _, _ := strings.Cut(t, "=")
	return strings.TrimSpace(k)
}

func readEnvMap() map[string]string {
	out := map[string]string{}
	for _, line := range readEnvLines() {
		if k := envLineKey(line); k != "" {
			v := strings.SplitN(strings.TrimSpace(line), "=", 2)[1]
			v = strings.TrimSpace(v)
			v = strings.Trim(strings.Trim(v, "'"), `"`)
			out[k] = v
		}
	}
	return out
}

func expandEnv(value string, table map[string]string) string {
	return envVarRe.ReplaceAllStringFunc(value, func(m string) string {
		name := envVarRe.FindStringSubmatch(m)[1]
		if v := os.Getenv(name); v != "" {
			return v
		}
		if v := table[name]; v != "" {
			return v
		}
		return m
	})
}

func writeEnvLines(lines []string) error {
	perm := os.FileMode(0o600)
	if st, err := os.Stat(envPath()); err == nil {
		perm = st.Mode().Perm()
	}
	content := strings.TrimRight(strings.Join(lines, "\n"), "\n") + "\n"
	return config.WriteFileAtomic(envPath(), []byte(content), perm)
}

func envSet(name, value string) (bool, error) {
	key := strings.TrimSpace(name)
	if !envKeyRe.MatchString(key) {
		return false, &cardError{"url", "invalid env name"}
	}
	text := strings.TrimSpace(value)
	if strings.ContainsAny(text, "\n\r\x00") {
		return false, &cardError{"url", "invalid env value"}
	}
	text = strings.Trim(strings.Trim(text, `"'`), " ")
	if text == "" {
		return false, &cardError{"url", "empty env value"}
	}
	lines := readEnvLines()
	rendered := key + "=" + text
	for i, line := range lines {
		if envLineKey(line) == key {
			lines[i] = rendered
			return false, writeEnvLines(lines)
		}
	}
	lines = append(lines, rendered)
	return true, writeEnvLines(lines)
}

func envUnset(name string) bool {
	key := strings.TrimSpace(name)
	kept := []string{}
	for _, line := range readEnvLines() {
		if envLineKey(line) != key {
			kept = append(kept, line)
		}
	}
	if len(kept) == len(readEnvLines()) {
		return false
	}
	_ = writeEnvLines(kept)
	return true
}

// ---------------------------------------------------------------- fetch & render

func displayURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	return u.Scheme + "://" + u.Host + u.Path
}

func explainErr(err error, locale string) (string, string) {
	zh := kit.IsZh(locale)
	var ce *cardError
	code, detail := "", ""
	if errors.As(err, &ce) {
		code, detail = ce.Code, ce.Detail
	} else {
		code = "fetch"
	}
	pick := func(zhText, enText string) string {
		if zh {
			return zhText
		}
		return enText
	}
	switch code {
	case "path":
		return pick("JSON 里没有路径 "+detail, "The JSON has no path "+detail),
			pick("用预览接口查看该 JSON 有哪些字段", "Use the preview endpoint to inspect available JSON paths")
	case "json":
		return pick("返回的不是 JSON："+detail, "That answer is not JSON: "+detail),
			pick("卡片要指向一个 JSON 接口；HTML 页面和纯文本没法套模板", "Point the card at a JSON API; HTML pages and plain text cannot be templated")
	case "large":
		return pick("返回内容太大（"+detail+"）", "The answer is too large ("+detail+")"),
			pick("工具最多读 2 MiB JSON；换个更小的接口或子资源", "Reads at most 2 MiB of JSON per card")
	case "url":
		return pick("不是 http(s) 地址："+detail, "Not an http(s) URL: "+detail),
			pick("只抓 http:// 和 https://；${NAME} 会从配置根的 .env 取值", "Only http:// and https:// URLs are fetched; ${NAME} expands from .env")
	case "template":
		return pick("模板不合法："+detail, "The template is not valid: "+detail),
			pick("支持 {a.b[0].c}、{price:,.0f}，{.} 表示聚焦节点", "Templates use {a.b[0].c}, {price:,.0f}, and {.} for the focus node")
	default:
		return pick("接口没有响应："+detail, "The endpoint did not answer: "+detail),
			pick("检查 URL 和网络；接口返回 4xx/5xx 也是这个提示", "Check the URL and network; a 4xx/5xx response also reports this")
	}
}

// Public quote/weather APIs often drop concurrent TLS connections from the same
// host (eastmoney resets parallel connections with EOF). Serialize per hostname,
// enforce a polite minimum gap between requests, and back off on transient errors.
type hostGate struct {
	mu   sync.Mutex
	next time.Time
}

var hostLocks sync.Map

func hostGateFor(host string) *hostGate {
	g, _ := hostLocks.LoadOrStore(host, &hostGate{})
	return g.(*hostGate)
}

func fetchJSON(c cardSpec) (any, error) {
	env := readEnvMap()
	u := expandEnv(c.URL, env)
	parsed, err := url.Parse(u)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, &cardError{"url", displayURL(c.URL)}
	}

	gate := hostGateFor(parsed.Host)
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if d := time.Until(gate.next); d > 0 {
		time.Sleep(d)
	}
	gate.next = time.Now().Add(150 * time.Millisecond)

	client := kit.DirectClient(8 * time.Second)
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(300*(1<<(attempt-1))) * time.Millisecond)
		}
		req, err := http.NewRequest(http.MethodGet, u, nil)
		if err != nil {
			return nil, &cardError{"url", displayURL(c.URL)}
		}
		for k, v := range c.Headers {
			req.Header.Set(k, expandEnv(v, env))
		}
		if req.Header.Get("Accept") == "" {
			req.Header.Set("Accept", "application/json")
		}
		if req.Header.Get("User-Agent") == "" {
			req.Header.Set("User-Agent", "ihub httpjson")
		}
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = resp.Body.Close()
			continue
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
		_ = resp.Body.Close()
		if err != nil {
			continue
		}
		if len(body) > maxBytes {
			return nil, &cardError{"large", fmt.Sprintf("%d KiB", len(body)/1024)}
		}
		var doc any
		if json.Unmarshal(body, &doc) != nil {
			return nil, &cardError{"json", displayURL(u)}
		}
		return doc, nil
	}
	return nil, &cardError{"fetch", displayURL(u)}
}

type renderedCard struct {
	Summary string           `json:"summary"`
	Blocks  []kit.Block      `json:"blocks"`
	Detail  []kit.DetailItem `json:"detail"`
	Missing []string         `json:"missing"`
}

func renderCard(c cardSpec, doc any) (renderedCard, error) {
	focus := doc
	if c.Path != "" {
		f, ok := resolvePath(doc, c.Path)
		if !ok {
			return renderedCard{}, &cardError{"path", c.Path}
		}
		focus = f
	}
	summary := ""
	gaps := []string{}
	if c.Value != "" {
		s, g, err := renderTemplate(c.Value, doc, focus)
		if err != nil {
			return renderedCard{}, &cardError{"template", c.Value}
		}
		summary = strings.TrimSpace(s)
		gaps = append(gaps, g...)
	}
	blocks := []kit.Block{}
	for _, b := range c.Blocks {
		lbl, g1, err := renderTemplate(b.Label, doc, focus)
		if err != nil {
			return renderedCard{}, &cardError{"template", b.Label}
		}
		val, g2, err := renderTemplate(b.Value, doc, focus)
		if err != nil {
			return renderedCard{}, &cardError{"template", b.Value}
		}
		gaps = append(gaps, g1...)
		gaps = append(gaps, g2...)
		blocks = append(blocks, kit.Block{Label: lbl, Value: val, Tone: b.Tone, ValueOnly: b.ValueOnly})
	}
	detail := []kit.DetailItem{}
	for _, t := range c.Detail {
		text, g, err := renderTemplate(t, doc, focus)
		if err != nil {
			return renderedCard{}, &cardError{"template", t}
		}
		gaps = append(gaps, g...)
		text = strings.TrimSpace(text)
		if text != "" && len(detail) < 5 {
			detail = append(detail, kit.DetailItem{Text: text})
		}
	}
	sort.Strings(gaps)
	uniq := []string{}
	seen := map[string]bool{}
	for _, g := range gaps {
		if !seen[g] {
			seen[g] = true
			uniq = append(uniq, g)
		}
	}
	return renderedCard{Summary: summary, Blocks: blocks, Detail: detail, Missing: uniq}, nil
}

// ---------------------------------------------------------------- cache

type cacheEntry struct {
	SpecHash string     `json:"spec_hash"`
	At       int64      `json:"at"` // last attempt time
	LastGood *cacheGood `json:"last_good,omitempty"`
	ErrMsg   string     `json:"err_msg,omitempty"`
	ErrHint  string     `json:"err_hint,omitempty"`
}

type cacheGood struct {
	At       int64        `json:"at"` // last successful fetch time
	Rendered renderedCard `json:"rendered"`
}

var (
	cacheMu   sync.Mutex
	memCache  map[string]cacheEntry
	cachePath string
)

func init() {
	cachePath = filepath.Join(kit.CacheDir(), "upstream-cache.json")
}

func loadCache() {
	cacheMu.Lock()
	defer cacheMu.Unlock()
	if memCache != nil {
		return
	}
	memCache = map[string]cacheEntry{}
	if raw, err := os.ReadFile(cachePath); err == nil {
		_ = json.Unmarshal(raw, &memCache)
	}
}

func saveCacheLocked() {
	raw, err := json.Marshal(memCache)
	if err == nil {
		_ = config.WriteFileAtomic(cachePath, raw, 0o644)
	}
}

func specHash(c cardSpec) string {
	raw, _ := json.Marshal(c)
	sum := sha1.Sum(raw)
	return hex.EncodeToString(sum[:8])
}

func cardCachedOrFetch(c cardSpec, locale string, force bool) (renderedCard, bool, cacheEntry) {
	loadCache()
	hash := specHash(c)
	now := time.Now().Unix()
	ttl := int64(c.Refresh)

	cacheMu.Lock()
	entry, hit := memCache[c.ID]
	if !hit || entry.SpecHash != hash {
		entry = cacheEntry{SpecHash: hash}
	}
	// Fresh last-good result within TTL.
	if !force && entry.LastGood != nil && now-entry.LastGood.At < ttl {
		g := entry.LastGood
		cacheMu.Unlock()
		return g.Rendered, true, cacheEntry{At: g.At}
	}
	// A recent failure (30s suppression): serve stale good if we have one, else error.
	if !force && entry.At > 0 && now-entry.At < 30 && entry.ErrMsg != "" {
		if entry.LastGood != nil {
			g := entry.LastGood
			cacheMu.Unlock()
			return g.Rendered, true, cacheEntry{At: g.At}
		}
		cacheMu.Unlock()
		return renderedCard{}, false, entry
	}
	cacheMu.Unlock()

	doc, err := fetchJSON(c)
	var rendered renderedCard
	var msg, hint string
	ok := err == nil
	if ok {
		rendered, err = renderCard(c, doc)
		if err != nil {
			ok = false
		}
	}
	if !ok {
		msg, hint = explainErr(err, locale)
	}
	nowAfter := time.Now().Unix()

	cacheMu.Lock()
	cur := memCache[c.ID]
	if cur.SpecHash != hash {
		cur = cacheEntry{SpecHash: hash}
	}
	cur.At = nowAfter
	if ok {
		cur.LastGood = &cacheGood{At: nowAfter, Rendered: rendered}
		cur.ErrMsg = ""
		cur.ErrHint = ""
	} else {
		cur.ErrMsg = msg
		cur.ErrHint = hint
	}
	memCache[c.ID] = cur
	saveCacheLocked()
	res := cur
	cacheMu.Unlock()

	if res.LastGood != nil {
		return res.LastGood.Rendered, true, cacheEntry{At: res.LastGood.At}
	}
	return renderedCard{}, false, res
}

// ---------------------------------------------------------------- HTTP & cells

func cellsHandler(w http.ResponseWriter, r *http.Request) {
	locale := kit.Locale(r)
	cards, _ := loadCards()
	force := r.URL.Query().Get("refresh") == "true"

	type result struct {
		idx  int
		cell kit.Cell
	}
	results := make([]result, len(cards))
	sem := make(chan struct{}, 8)
	var wg sync.WaitGroup
	for i, c := range cards {
		wg.Add(1)
		go func(idx int, cc cardSpec) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			zone := cc.Zone
			if zone != "todo" {
				zone = "status"
			}
			cell := kit.Cell{
				ID:         "httpjson." + cc.ID,
				Title:      cc.Title,
				Zone:       zone,
				Order:      80 + cc.Order,
				Source:     "httpjson:" + cc.ID,
				StaleAfter: cc.StaleAfter,
				Href:       "/?tool=httpjson",
				UpdatedAt:  time.Now().Unix(),
			}
			rendered, ok, entry := cardCachedOrFetch(cc, locale, force)
			if entry.At > 0 {
				cell.UpdatedAt = entry.At
			}
			if ok {
				cell.Status = "ok"
				summary := rendered.Summary
				if summary == "" {
					parts := []string{}
					for _, b := range rendered.Blocks {
						parts = append(parts, strings.TrimSpace(b.Label+" "+b.Value))
					}
					summary = strings.Join(parts, " · ")
				}
				if summary == "" {
					summary = cc.Title
				}
				cell.Summary = kit.Clip(summary, 80)
				if len(rendered.Blocks) > 0 {
					cell.Blocks = rendered.Blocks
				}
				cell.Detail = rendered.Detail
			} else {
				cell.Status = "warn"
				cell.Summary = kit.Clip(entry.ErrMsg, 80)
				cell.SourceError = &kit.SourceError{Message: entry.ErrMsg, Hint: entry.ErrHint}
			}
			results[idx] = result{idx: idx, cell: cell}
		}(i, c)
	}
	wg.Wait()

	cells := make([]kit.Cell, len(results))
	for i, r := range results {
		cells[i] = r.cell
	}
	kit.WriteJSON(w, http.StatusOK, map[string]any{"cells": cells})
}

func NewHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tile/cells", cellsHandler)

	// Served to the plugin's own panel origin (<id>.plugins.localhost) for initial UI language.
	mux.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		loc := "zh-CN"
		if cfg, _, err := config.LoadFrom(filepath.Join(configRoot(), "ihub.yaml")); err == nil && strings.TrimSpace(cfg.Locale) != "" {
			loc = cfg.Locale
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "settings": map[string]any{"ui_language": loc}})
	})

	mux.HandleFunc("GET /api/httpjson/config", func(w http.ResponseWriter, r *http.Request) {
		cards, err := loadCards()
		if err != nil {
			kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "config": map[string]any{"cards": []any{}}, "path": configPath()})
			return
		}
		if cards == nil {
			cards = []cardSpec{}
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "config": map[string]any{"cards": cards}, "path": configPath()})
	})

	mux.HandleFunc("POST /api/httpjson/config", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Cards any `json:"cards"`
		}
		if !kit.DecodeJSON(w, r, &body) {
			return
		}
		cards, _, err := cleanCards(body.Cards, true)
		if err != nil {
			msg, hint := explainErr(err, kit.Locale(r))
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg, "hint": hint})
			return
		}
		if err := saveCards(cards); err != nil {
			kit.WriteJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		cacheMu.Lock()
		memCache = nil
		cacheMu.Unlock()
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "config": map[string]any{"cards": cards}, "path": configPath()})
	})

	mux.HandleFunc("POST /api/httpjson/preview", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Card map[string]any `json:"card"`
		}
		if !kit.DecodeJSON(w, r, &body) || body.Card == nil {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "card is required"})
			return
		}
		c, err := cleanCard(body.Card, 0)
		if err != nil {
			msg, hint := explainErr(err, kit.Locale(r))
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg, "hint": hint})
			return
		}
		doc, err := fetchJSON(c)
		if err != nil {
			msg, hint := explainErr(err, kit.Locale(r))
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg, "hint": hint})
			return
		}
		rendered, err := renderCard(c, doc)
		if err != nil {
			msg, hint := explainErr(err, kit.Locale(r))
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg, "hint": hint})
			return
		}
		focus := doc
		if c.Path != "" {
			if f, ok := resolvePath(doc, c.Path); ok {
				focus = f
			}
		}
		fields := []map[string]string{}
		listFields(doc, "", &fields, 0)
		var nodeStr any
		switch focus.(type) {
		case map[string]any, []any:
			raw, _ := json.Marshal(focus)
			s := string(raw)
			if len(s) > 4000 {
				s = s[:4000]
			}
			nodeStr = s
		default:
			nodeStr = nil
		}
		focusText := plain(focus)
		if focus == nil {
			focusText = ""
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{
			"ok": true, "summary": rendered.Summary, "blocks": rendered.Blocks, "detail": rendered.Detail,
			"missing": rendered.Missing, "fields": fields, "focus": focusText, "node": nodeStr,
		})
	})

	mux.HandleFunc("GET /api/httpjson/env", func(w http.ResponseWriter, r *http.Request) {
		vars := []string{}
		seen := map[string]bool{}
		for _, line := range readEnvLines() {
			if k := envLineKey(line); k != "" && !seen[k] {
				seen[k] = true
				vars = append(vars, k)
			}
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "path": envPath(), "vars": vars})
	})
	mux.HandleFunc("POST /api/httpjson/env", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if !kit.DecodeJSON(w, r, &body) {
			return
		}
		created, err := envSet(toStr(body["name"]), toStr(body["value"]))
		if err != nil {
			msg, hint := explainErr(err, kit.Locale(r))
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": msg, "hint": hint})
			return
		}
		names := []string{}
		for _, line := range readEnvLines() {
			if k := envLineKey(line); k != "" {
				names = append(names, k)
			}
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "name": strings.TrimSpace(toStr(body["name"])), "created": created, "vars": names, "path": envPath()})
	})
	mux.HandleFunc("DELETE /api/httpjson/env", func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Query().Get("name")
		removed := envUnset(name)
		if !removed {
			kit.WriteJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "env variable not set: " + strings.TrimSpace(name)})
			return
		}
		names := []string{}
		for _, line := range readEnvLines() {
			if k := envLineKey(line); k != "" {
				names = append(names, k)
			}
		}
		kit.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": strings.TrimSpace(name), "vars": names, "path": envPath()})
	})

	return mux
}

// ---------------------------------------------------------------- helpers

func toStr(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func intFrom(v any, def int) int {
	switch n := v.(type) {
	case int:
		return n
	case float64:
		return int(n)
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		if err == nil {
			return i
		}
	}
	return def
}

func intStrict(v any) (int, bool) {
	switch n := v.(type) {
	case int:
		return n, true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	}
	return 0, false
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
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

// Main serves the plugin as a standalone process on IHUB_LISTEN.
func Main() error {
	return kit.Run("httpjson", NewHandler())
}
