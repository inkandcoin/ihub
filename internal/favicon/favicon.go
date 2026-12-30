// Package favicon fetches and caches high-resolution website icons on disk.
//
// The on-disk cache format and key derivation intentionally match the shared
// ~/.ihub/favicons cache so existing cached icons are reused directly.
package favicon

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/inkandcoin/ihub/internal/config"
)

const (
	maxBytes    = 256 * 1024
	ttlOK       = 7 * 24 * time.Hour
	ttlFail     = time.Hour
	userAgent   = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	cacheVerKey = "v6:"
)

// Result is a fetched icon payload.
type Result struct {
	Data []byte
	MIME string
}

// Store reads and populates one favicon cache directory.
type Store struct {
	cacheDir string
	client   *http.Client
}

// NewStore creates a favicon cache rooted at cacheDir.
func NewStore(cacheDir string) *Store {
	tr := &http.Transport{
		Proxy:               nil, // Never route local/intranet icon fetches through env proxies.
		MaxIdleConns:        32,
		IdleConnTimeout:     60 * time.Second,
		TLSHandshakeTimeout: 4 * time.Second,
	}
	return &Store{
		cacheDir: cacheDir,
		client:   &http.Client{Transport: tr},
	}
}

type cacheEntry struct {
	TS   float64 `json:"ts"`
	MIME string  `json:"mime"`
	B64  string  `json:"b64"`
}

var (
	reLinkTag  = regexp.MustCompile(`(?is)<link\b[^>]*>`)
	reHTMLAttr = regexp.MustCompile(`(?i)([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>` + "`" + `]+))`)
	reSize     = regexp.MustCompile(`(\d+)\s*[xX]\s*(\d+)`)
	reColorHex = regexp.MustCompile(`(?i)(?:fill|stroke|stop-color|color)\s*[:=]\s*["']?(#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\))`)
	reNums     = regexp.MustCompile(`\d+`)
)

// ForURL fetches (or serves from cache) the best available favicon for href/directURL/namedIcon.
func (s *Store) ForURL(href, directURL, namedIcon string) (Result, bool) {
	directURL = strings.TrimSpace(directURL)
	href = strings.TrimSpace(href)
	cacheKey := directURL
	if cacheKey == "" {
		cacheKey = href
	}
	if !strings.HasPrefix(strings.ToLower(cacheKey), "http://") && !strings.HasPrefix(strings.ToLower(cacheKey), "https://") {
		return Result{}, false
	}

	sum := sha1.Sum([]byte(cacheVerKey + cacheKey))
	cacheFile := filepath.Join(s.cacheDir, hex.EncodeToString(sum[:])+".json")
	now := time.Now()

	if raw, err := os.ReadFile(cacheFile); err == nil {
		var ce cacheEntry
		if json.Unmarshal(raw, &ce) == nil {
			age := now.Sub(time.Unix(int64(ce.TS), 0))
			if ce.B64 != "" && age >= 0 && age < ttlOK {
				if data, err := base64.StdEncoding.DecodeString(ce.B64); err == nil {
					mime := ce.MIME
					if mime == "" {
						mime = "image/x-icon"
					}
					return Result{Data: data, MIME: mime}, true
				}
			}
			if ce.B64 == "" && age >= 0 && age < ttlFail {
				return Result{}, false
			}
		}
	}

	var found Result
	if directURL != "" {
		found, _ = s.fetchImage(directURL, 4*time.Second)
	}
	if len(found.Data) == 0 && (strings.HasPrefix(strings.ToLower(href), "http://") || strings.HasPrefix(strings.ToLower(href), "https://")) {
		found = s.crawl(href, namedIcon)
	}

	ce := cacheEntry{TS: float64(now.Unix())}
	if len(found.Data) > 0 {
		ce.MIME = found.MIME
		ce.B64 = base64.StdEncoding.EncodeToString(found.Data)
	}
	_ = os.MkdirAll(s.cacheDir, 0o755)
	if raw, err := json.Marshal(ce); err == nil {
		_ = config.WriteFileAtomic(cacheFile, raw, 0o644)
	}
	return found, len(found.Data) > 0
}

type candidate struct {
	score int
	url   string
}

func (s *Store) crawl(href, namedIcon string) Result {
	scored := []candidate{}
	if strings.HasPrefix(namedIcon, "http://") || strings.HasPrefix(namedIcon, "https://") {
		scored = append(scored, candidate{6000, namedIcon})
	}

	pageURL := href
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, href, nil)
	req.Header.Set("User-Agent", userAgent)
	resp, err := s.client.Do(req)
	if err == nil {
		finalURL := href
		if resp.Request != nil && resp.Request.URL != nil {
			finalURL = resp.Request.URL.String()
		}
		if resp.StatusCode == http.StatusOK {
			ct := strings.ToLower(resp.Header.Get("Content-Type"))
			if strings.Contains(ct, "html") {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 262144))
				parsed, manifestURL := htmlIconCandidates(string(body), finalURL)
				scored = append(scored, parsed...)
				if manifestURL != "" {
					scored = append(scored, s.manifestCandidates(manifestURL)...)
				}
			}
		}
		_ = resp.Body.Close()
		if finalURL != "" {
			pageURL = finalURL
		}
	}
	cancel()

	parsedOrigin, _ := url.Parse(pageURL)
	if parsedOrigin != nil && parsedOrigin.Scheme != "" && parsedOrigin.Host != "" {
		origin := parsedOrigin.Scheme + "://" + parsedOrigin.Host
		scored = append(scored,
			candidate{300, origin + "/apple-touch-icon.png"},
			candidate{290, origin + "/apple-touch-icon-precomposed.png"},
			candidate{280, origin + "/android-chrome-192x192.png"},
		)
	}
	hostName := ""
	if parsedOrigin != nil {
		hostName = parsedOrigin.Hostname()
	}
	if hostName == "" {
		if u, err := url.Parse(href); err == nil {
			hostName = u.Hostname()
		}
	}
	if hostName != "" {
		scored = append(scored,
			candidate{270, "https://icon.horse/icon/" + hostName},
			candidate{260, "https://www.google.com/s2/favicons?domain=" + url.QueryEscape(hostName) + "&sz=128"},
			candidate{250, "https://icons.duckduckgo.com/ip3/" + hostName + ".ico"},
		)
	}
	if parsedOrigin != nil && parsedOrigin.Scheme != "" && parsedOrigin.Host != "" {
		origin := parsedOrigin.Scheme + "://" + parsedOrigin.Host
		scored = append(scored, candidate{120, origin + "/favicon.png"}, candidate{32, origin + "/favicon.ico"})
	}

	best := map[string]int{}
	for _, c := range scored {
		if c.url == "" {
			continue
		}
		if prev, ok := best[c.url]; !ok || c.score > prev {
			best[c.url] = c.score
		}
	}
	ordered := make([]candidate, 0, len(best))
	for u, sc := range best {
		ordered = append(ordered, candidate{sc, u})
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].score != ordered[j].score {
			return ordered[i].score > ordered[j].score
		}
		return ordered[i].url < ordered[j].url
	})

	var monoSVG Result
	limit := len(ordered)
	if limit > 8 {
		limit = 8
	}
	for i := 0; i < limit; i++ {
		u := ordered[i].url
		var res Result
		if strings.Contains(u, "icon.horse") {
			res = s.fetchIconHorse(u, 2500*time.Millisecond)
		} else {
			res, _ = s.fetchImage(u, 4*time.Second)
		}
		if len(res.Data) == 0 {
			continue
		}
		if res.MIME == "image/svg+xml" && svgIsMonochrome(res.Data) {
			if len(monoSVG.Data) == 0 {
				monoSVG = res
			}
			continue
		}
		return res
	}
	return monoSVG
}

func (s *Store) manifestCandidates(manifestURL string) []candidate {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, manifestURL, nil)
	req.Header.Set("User-Agent", userAgent)
	resp, err := s.client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return nil
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return nil
	}
	var doc struct {
		Icons []struct {
			Src   string `json:"src"`
			Sizes string `json:"sizes"`
			Type  string `json:"type"`
		} `json:"icons"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	base, _ := url.Parse(manifestURL)
	out := []candidate{}
	for _, ic := range doc.Icons {
		src := strings.TrimSpace(ic.Src)
		if src == "" || base == nil {
			continue
		}
		ref, err := url.Parse(src)
		if err != nil {
			continue
		}
		full := base.ResolveReference(ref).String()
		if !strings.HasPrefix(full, "http://") && !strings.HasPrefix(full, "https://") {
			continue
		}
		out = append(out, candidate{iconScore("", full, ic.Sizes, ic.Type, true, true), full})
	}
	return out
}

func htmlIconCandidates(page, pageURL string) ([]candidate, string) {
	base, _ := url.Parse(pageURL)
	if base == nil {
		return nil, ""
	}
	out := []candidate{}
	manifestURL := ""
	for _, tag := range reLinkTag.FindAllString(page, -1) {
		attrs := map[string]string{}
		for _, m := range reHTMLAttr.FindAllStringSubmatch(tag, -1) {
			val := m[2] + m[3] + m[4]
			key := strings.ToLower(m[1])
			if _, exists := attrs[key]; !exists {
				attrs[key] = strings.TrimSpace(html.UnescapeString(val))
			}
		}
		rel := strings.ToLower(attrs["rel"])
		href := attrs["href"]
		if href == "" {
			continue
		}
		ref, err := url.Parse(href)
		if err != nil {
			continue
		}
		full := base.ResolveReference(ref).String()
		isManifest := false
		for _, f := range strings.Fields(rel) {
			if f == "manifest" {
				isManifest = true
			}
		}
		if isManifest {
			if manifestURL == "" {
				manifestURL = full
			}
			continue
		}
		hasIcon := false
		for _, f := range strings.Fields(rel) {
			if strings.Contains(f, "icon") {
				hasIcon = true
			}
		}
		if !hasIcon || (!strings.HasPrefix(full, "http://") && !strings.HasPrefix(full, "https://")) {
			continue
		}
		out = append(out, candidate{iconScore(rel, full, attrs["sizes"], attrs["type"], false, true), full})
	}
	return out, manifestURL
}

func iconScore(rel, rawURL, sizes, mime string, manifest, declared bool) int {
	low := strings.ToLower(strings.SplitN(rawURL, "?", 2)[0])
	dim := 0
	if strings.Contains(strings.ToLower(sizes), "any") {
		dim = 10000
	} else {
		for _, m := range reSize.FindAllStringSubmatch(sizes, -1) {
			w, _ := strconv.Atoi(m[1])
			h, _ := strconv.Atoi(m[2])
			if w > dim {
				dim = w
			}
			if h > dim {
				dim = h
			}
		}
	}
	score := 64
	if dim > 0 {
		score = dim
	} else if strings.HasSuffix(low, ".svg") {
		score = 512
	} else if strings.HasSuffix(low, ".png") || strings.HasSuffix(low, ".webp") {
		score = 128
	} else if strings.HasSuffix(low, ".ico") {
		score = 32
	}
	relL := strings.ToLower(rel)
	if strings.Contains(strings.ToLower(mime), "svg") || strings.HasSuffix(low, ".svg") {
		score += 2000
	}
	if strings.Contains(relL, "apple-touch-icon") {
		score += 600
	} else if strings.Contains(relL, "mask-icon") {
		score -= 400
	}
	if manifest {
		score += 300
	}
	if declared {
		score += 1000
	}
	return score
}

func svgIsMonochrome(data []byte) bool {
	text := string(data)
	for _, m := range reColorHex.FindAllStringSubmatch(text, -1) {
		c := strings.ToLower(m[1])
		if strings.HasPrefix(c, "#") {
			hexPart := c[1:]
			if len(hexPart) == 3 || len(hexPart) == 4 {
				hexPart = fmt.Sprintf("%c%c%c%c%c%c", hexPart[0], hexPart[0], hexPart[1], hexPart[1], hexPart[2], hexPart[2])
			}
			if len(hexPart) >= 6 {
				r, e1 := strconv.ParseUint(hexPart[0:2], 16, 8)
				g, e2 := strconv.ParseUint(hexPart[2:4], 16, 8)
				b, e3 := strconv.ParseUint(hexPart[4:6], 16, 8)
				if e1 == nil && e2 == nil && e3 == nil {
					mx := max(r, g, b)
					mn := min(r, g, b)
					if mx-mn > 12 {
						return false
					}
				}
			}
		} else if strings.HasPrefix(c, "rgb") {
			nums := reNums.FindAllString(c, 3)
			if len(nums) == 3 {
				vals := make([]uint64, 3)
				for i, n := range nums {
					vals[i], _ = strconv.ParseUint(n, 10, 64)
				}
				mx := max(vals[0], vals[1], vals[2])
				mn := min(vals[0], vals[1], vals[2])
				if mx-mn > 12 {
					return false
				}
			}
		} else if strings.HasPrefix(c, "hsl") {
			parts := strings.Split(strings.TrimSuffix(c[strings.Index(c, "(")+1:], ")"), ",")
			if len(parts) > 1 {
				sat, _ := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(parts[1]), "%"), 64)
				if sat > 5 {
					return false
				}
			}
		}
	}
	return true
}

func (s *Store) fetchIconHorse(rawURL string, timeout time.Duration) Result {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "image/*,*/*;q=0.8")
	resp, err := s.client.Do(req)
	if err != nil {
		return Result{}
	}
	defer func() { _ = resp.Body.Close() }()
	if strings.EqualFold(resp.Header.Get("X-Icon-Fallback"), "true") {
		return Result{}
	}
	res := readValidatedImage(resp, rawURL)
	src := strings.TrimSpace(resp.Header.Get("X-Icon-Source"))
	if strings.HasPrefix(src, "http://") || strings.HasPrefix(src, "https://") {
		if larger, ok := s.fetchImage(src, timeout); ok {
			return larger
		}
	}
	return res
}

func (s *Store) fetchImage(rawURL string, timeout time.Duration) (Result, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "image/*,*/*;q=0.8")
	resp, err := s.client.Do(req)
	if err != nil {
		return Result{}, false
	}
	defer func() { _ = resp.Body.Close() }()
	res := readValidatedImage(resp, rawURL)
	return res, len(res.Data) > 0
}

func readValidatedImage(resp *http.Response, rawURL string) Result {
	if resp.StatusCode != http.StatusOK {
		return Result{}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxBytes {
		return Result{}
	}
	ctype := strings.ToLower(strings.TrimSpace(strings.SplitN(resp.Header.Get("Content-Type"), ";", 2)[0]))
	if strings.HasPrefix(ctype, "text/html") || ctype == "application/json" || ctype == "text/plain" {
		return Result{}
	}
	head := strings.ToLower(strings.TrimSpace(string(raw[:min(len(raw), 512)])))
	if strings.HasPrefix(head, "<!doctype") || strings.HasPrefix(head, "<html") || strings.HasPrefix(head, "<head") || strings.HasPrefix(head, "<body") {
		return Result{}
	}
	finalURL := rawURL
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	return Result{Data: bytes.Clone(raw), MIME: guessMIME(finalURL, ctype)}
}

func guessMIME(rawURL, ctype string) string {
	if strings.HasPrefix(ctype, "image/") {
		return ctype
	}
	low := strings.ToLower(strings.SplitN(rawURL, "?", 2)[0])
	switch {
	case strings.HasSuffix(low, ".svg"):
		return "image/svg+xml"
	case strings.HasSuffix(low, ".png"):
		return "image/png"
	case strings.HasSuffix(low, ".webp"):
		return "image/webp"
	case strings.HasSuffix(low, ".gif"):
		return "image/gif"
	case strings.HasSuffix(low, ".jpg"), strings.HasSuffix(low, ".jpeg"):
		return "image/jpeg"
	default:
		return "image/x-icon"
	}
}

// MigrateDir moves a legacy cache directory to its new path when the target does not exist yet.
func MigrateDir(newDir, oldDir string) {
	if newDir == oldDir {
		return
	}
	if _, err := os.Stat(newDir); !os.IsNotExist(err) {
		return
	}
	if fi, err := os.Stat(oldDir); err != nil || !fi.IsDir() {
		return
	}
	if err := os.MkdirAll(filepath.Dir(newDir), 0o755); err == nil {
		_ = os.Rename(oldDir, newDir)
	}
}
