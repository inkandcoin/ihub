package cards

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var severityRank = map[string]int{"ok": 0, "warn": 1, "alert": 2}

var (
	secureTransport = newHTTPTransport(false)
	insecureTransport = newHTTPTransport(true)
)

func newHTTPTransport(insecure bool) *http.Transport {
	return &http.Transport{
		Proxy: nil,
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 8 * time.Second,
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: insecure},
	}
}

func widgetClient(insecure bool, timeout time.Duration) *http.Client {
	tr := secureTransport
	if insecure {
		tr = insecureTransport
	}
	return &http.Client{Transport: tr, Timeout: timeout}
}

func probeHTTPClient() *http.Client {
	return &http.Client{
		Transport: secureTransport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func httpProbe(rawURL string, timeout time.Duration, locale string) (string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "alert", ct(locale, "probe.failed", map[string]any{"error": ct(locale, "probe.request", nil)})
	}
	start := time.Now()
	resp, err := probeHTTPClient().Do(req)
	if err != nil {
		reason := classifyProbeErr(err, locale)
		return "alert", ct(locale, "probe.failed", map[string]any{"error": reason})
	}
	code := resp.StatusCode
	_ = resp.Body.Close()
	ms := int(time.Since(start).Milliseconds())
	if code < 400 {
		return "ok", ct(locale, "probe.ok", map[string]any{"code": code, "ms": ms})
	}
	if code < 500 {
		return "warn", ct(locale, "probe.warn", map[string]any{"code": code, "ms": ms})
	}
	return "alert", ct(locale, "probe.alert", map[string]any{"code": code, "ms": ms})
}

func classifyProbeErr(err error, locale string) string {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() || errors.Is(err, context.DeadlineExceeded) {
		return ct(locale, "probe.timeout", nil)
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "certificate") || strings.Contains(msg, "tls:") || strings.Contains(msg, "tls handshake") {
		return ct(locale, "probe.tls", nil)
	}
	return ct(locale, "probe.connection", nil)
}

func tcpProbe(target string, locale string) (string, string) {
	raw := target
	if !strings.Contains(raw, "://") {
		raw = "//" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return "alert", ct(locale, "probe.failed", map[string]any{"error": ct(locale, "probe.connection", nil)})
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	start := time.Now()
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 3*time.Second)
	if err != nil {
		reason := ct(locale, "probe.connection", nil)
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() {
			reason = ct(locale, "probe.timeout", nil)
		}
		return "alert", ct(locale, "probe.failed", map[string]any{"error": reason})
	}
	_ = conn.Close()
	ms := int(time.Since(start).Milliseconds())
	return "ok", ct(locale, "probe.ok", map[string]any{"code": "TCP", "ms": ms})
}

type widgetResult struct {
	status  string
	metrics string
	hits    []string
	problem string
	blocks  []Block
}

func proxmoxAgg(payload map[string]any, nodeName string) map[string]any {
	rows, _ := payload["data"].([]any)
	running := func(kind string) string {
		total, up := 0, 0
		for _, r := range rows {
			m := asMap(r)
			if m == nil || m["type"] != kind {
				continue
			}
			total++
			if m["status"] == "running" {
				up++
			}
		}
		return fmt.Sprintf("%d / %d", up, total)
	}
	var nodes []map[string]any
	for _, r := range rows {
		if m := asMap(r); m != nil && m["type"] == "node" {
			nodes = append(nodes, m)
		}
	}
	var chosen map[string]any
	for _, n := range nodes {
		if nodeName != "" && n["node"] == nodeName {
			chosen = n
			break
		}
	}
	if chosen == nil && len(nodes) > 0 {
		chosen = nodes[0]
	}
	if chosen == nil {
		chosen = map[string]any{}
	}
	var ratio any
	mem, okMem := toNumber(chosen["mem"])
	maxmem, okMax := toNumber(chosen["maxmem"])
	if okMem && okMax && maxmem != 0 {
		ratio = mem / maxmem
	}
	return map[string]any{
		"vms": running("qemu"),
		"cts": running("lxc"),
		"cpu": chosen["cpu"],
		"mem": ratio,
	}
}

func adguardAgg(payload map[string]any) map[string]any {
	parts := []any{payload["num_replaced_safebrowsing"], payload["num_replaced_parental"], payload["num_replaced_safesearch"]}
	sum := 0.0
	count := 0
	for _, p := range parts {
		if n, ok := toNumber(p); ok {
			sum += n
			count++
		}
	}
	var filtered any
	if count > 0 {
		filtered = sum
	}
	var latency any
	if v, ok := toNumber(payload["avg_processing_time"]); ok {
		latency = v * 1000
	}
	return map[string]any{"filtered": filtered, "latency_ms": latency}
}

func readWidget(w Widget, env map[string]string, locale string) widgetResult {
	timeout := time.Duration(w.Timeout) * time.Second
	if timeout <= 0 {
		timeout = 6 * time.Second
	}
	doGet := func(rawURL string) (*http.Response, error) {
		req, err := http.NewRequest(http.MethodGet, expandEnv(rawURL, env), nil)
		if err != nil {
			return nil, err
		}
		for k, v := range w.Headers {
			req.Header.Set(expandEnv(k, env), expandEnv(v, env))
		}
		if w.Auth != nil {
			req.SetBasicAuth(expandEnv(w.Auth.Username, env), expandEnv(w.Auth.Password, env))
		}
		return widgetClient(w.Insecure, timeout).Do(req)
	}

	resp, err := doGet(w.URL)
	if err != nil {
		return widgetResult{status: "alert", problem: ct(locale, "err.request", map[string]any{"error": classifyProbeErr(err, locale)})}
	}
	if resp.StatusCode >= 400 && w.FallbackURL != "" {
		_ = resp.Body.Close()
		if r2, err2 := doGet(w.FallbackURL); err2 == nil {
			resp = r2
		}
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode >= 400 {
		return widgetResult{status: "alert", problem: ct(locale, "err.http", map[string]any{"code": resp.StatusCode})}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if err != nil {
		return widgetResult{status: "warn", problem: ct(locale, "err.not_json", nil)}
	}
	var data any
	if json.Unmarshal(raw, &data) != nil {
		return widgetResult{status: "warn", problem: ct(locale, "err.not_json", nil)}
	}

	if w.Transform != "" {
		if dm, ok := data.(map[string]any); ok {
			merged := make(map[string]any, len(dm)+1)
			for k, v := range dm {
				merged[k] = v
			}
			switch w.Transform {
			case "proxmox":
				merged["agg"] = proxmoxAgg(dm, w.Node)
			case "adguard":
				merged["agg"] = adguardAgg(dm)
			}
			data = merged
		}
	}

	status, hits, tones := applyRules(w.Rules, data, locale)
	parts := []string{}
	blocks := []Block{}
	for _, m := range w.Mappings {
		text := formatVal(pickPath(data, m.Field), m.Format, m.Unit)
		if text == "" {
			continue
		}
		parts = append(parts, m.Label+" "+text)
		block := Block{Label: m.Label, Value: text}
		names := map[string]bool{
			strings.ToLower(m.Label): true,
			strings.ToLower(m.Field): true,
		}
		if m.I18n != "" {
			trimmed := strings.TrimPrefix(m.I18n, "@")
			pieces := strings.Split(trimmed, ".")
			names[strings.ToLower(trimmed)] = true
			names[strings.ToLower(pieces[len(pieces)-1])] = true
		}
		keys := make([]string, 0, len(tones))
		for k := range tones {
			keys = append(keys, k)
		}
		sortStrings(keys)
		for _, k := range keys {
			if names[strings.ToLower(k)] {
				block.Tone = tones[k].tone
				block.ValueOnly = tones[k].valueOnly
				break
			}
		}
		blocks = append(blocks, block)
	}
	return widgetResult{
		status:  status,
		metrics: strings.Join(parts, " · "),
		hits:    hits,
		blocks:  blocks,
	}
}

type ruleTone struct {
	tone      string
	valueOnly bool
}

func applyRules(rules []Rule, data any, locale string) (string, []string, map[string]ruleTone) {
	worst := "ok"
	hits := []string{}
	tones := map[string]ruleTone{}
	for _, rule := range rules {
		value := pickPath(data, rule.Field)
		if value == nil {
			continue
		}
		matched := false
		if rule.Key == "numeric" {
			left, okLeft := toNumber(value)
			if whenIsBetween(rule.When) {
				if arr := asSlice(rule.Value); okLeft && len(arr) == 2 {
					low, ok1 := toNumber(arr[0])
					high, ok2 := toNumber(arr[1])
					if ok1 && ok2 {
						inside := low <= left && left <= high
						if rule.When == "between" {
							matched = inside
						} else {
							matched = !inside
						}
					}
				}
			} else if okLeft {
				if right, okRight := toNumber(rule.Value); okRight {
					switch rule.When {
					case "gt":
						matched = left > right
					case "gte":
						matched = left >= right
					case "lt":
						matched = left < right
					case "lte":
						matched = left <= right
					case "eq":
						matched = left == right
					case "ne":
						matched = left != right
					}
				}
			}
		} else {
			text := anyToText(value)
			expected := ""
			if rule.Value != nil {
				expected = anyToText(rule.Value)
			}
			switch rule.When {
			case "equals":
				matched = text == expected
			case "includes":
				matched = strings.Contains(text, expected)
			case "startsWith":
				matched = strings.HasPrefix(text, expected)
			case "endsWith":
				matched = strings.HasSuffix(text, expected)
			case "regex":
				if re, err := regexp.Compile(expected); err == nil {
					matched = re.MatchString(text)
				}
			}
		}
		if matched {
			if severityRank[rule.Status] > severityRank[worst] {
				worst = rule.Status
			}
			if cur, ok := tones[rule.Field]; !ok || severityRank[rule.Status] > severityRank[cur.tone] {
				tones[rule.Field] = ruleTone{tone: rule.Status, valueOnly: rule.ValueOnly}
			}
			if !rule.Silent && rule.Status != "ok" {
				disp := displayVal(value)
				if disp == "" {
					disp = "—"
				}
				hits = append(hits, ct(locale, "detail.rule", map[string]any{
					"field": rule.Field, "value": disp, "status": rule.Status,
				}))
			}
		}
	}
	return worst, hits, tones
}

func whenIsBetween(w string) bool { return w == "between" || w == "outside" }

func anyToText(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}

func toStr(v any) string { return anyToText(v) }

func assembleCard(card Entry, wResults []widgetResult, probe *struct{ status, text string }, locale string) outcome {
	status := "ok"
	detail := []string{}
	problem := ""

	blocks := []Block{}
	metrics := ""
	for _, w := range wResults {
		blocks = append(blocks, w.blocks...)
		if severityRank[w.status] > severityRank[status] {
			status = w.status
		}
		if metrics != "" && w.metrics != "" {
			metrics += " · " + w.metrics
		} else if w.metrics != "" {
			metrics = w.metrics
		}
		detail = append(detail, w.hits...)
		if w.problem != "" && problem == "" {
			problem = w.problem
		}
	}
	if len(blocks) > 8 {
		blocks = blocks[:8]
	}

	lines := []string{}
	if probe != nil {
		if severityRank[probe.status] > severityRank[status] {
			status = probe.status
		}
		if (card.StatusStyle == "basic" || card.StatusStyle == "ms") && probe.text != "" {
			lines = append(lines, probe.text)
		}
	}
	if len(card.Widgets) > 0 && metrics == "" && problem == "" {
		if severityRank["warn"] > severityRank[status] {
			status = "warn"
		}
		problem = ct(locale, "err.no_fields", map[string]any{"id": card.Title})
	}
	if problem != "" && metrics == "" {
		hide := false
		for _, w := range card.Widgets {
			if w.HideErrors {
				hide = true
				break
			}
		}
		if hide {
			summary := card.Description
			if summary == "" {
				summary = ct(locale, "summary.link", nil)
			}
			return outcome{OK: true, Status: "alert", Summary: clipSummary(summary, 80), Blocks: blocks}
		}
		return outcome{OK: false, ErrMsg: problem, ErrHint: ct(locale, "err.hint", map[string]any{"id": card.Title})}
	}
	detail = append(lines, detail...)
	if problem != "" {
		detail = append(detail, problem)
	}
	if len(detail) > 5 {
		detail = detail[:5]
	}

	summary := card.Description
	if summary == "" {
		summary = metrics
	}
	if summary == "" {
		summary = card.Abbr
	}
	if summary == "" {
		summary = card.Href
	}
	if summary == "" {
		summary = ct(locale, "summary.link", nil)
	}
	variant := ""
	if card.IconsOnly {
		variant = "icon"
	}
	dItems := make([]DetailItem, 0, len(detail))
	for _, d := range detail {
		dItems = append(dItems, DetailItem{Text: d})
	}
	return outcome{
		OK:      true,
		Status:  status,
		Summary: clipSummary(summary, 80),
		Detail:  dItems,
		Blocks:  blocks,
		Icon:    resolveIcon(card.Icon),
		Variant: variant,
		Abbr:    card.Abbr,
	}
}

// fetchServiceCards evaluates all service cards concurrently, and each card's
// widgets and probe concurrently too (cost = slowest endpoint, never the sum).
func fetchServiceCards(entries []Entry, env map[string]string, locale string) map[string]outcome {
	out := make(map[string]outcome, len(entries))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, card := range entries {
		if !card.Enabled {
			continue
		}
		wg.Add(1)
		go func(c Entry) {
			defer wg.Done()
			wResults := make([]widgetResult, len(c.Widgets))
			var inner sync.WaitGroup
			for i, w := range c.Widgets {
				inner.Add(1)
				go func(idx int, ww Widget) {
					defer inner.Done()
					wResults[idx] = readWidget(ww, env, locale)
				}(i, w)
			}
			var probeRes *struct{ status, text string }
			probeDone := make(chan struct{})
			go func() {
				defer close(probeDone)
				if c.Monitor != "" {
					s, t := httpProbe(c.Monitor, 6*time.Second, locale)
					probeRes = &struct{ status, text string }{s, t}
				} else if c.Ping != "" && len(c.Widgets) == 0 {
					s, t := tcpProbe(c.Ping, locale)
					probeRes = &struct{ status, text string }{s, t}
				}
			}()
			inner.Wait()
			<-probeDone
			res := assembleCard(c, wResults, probeRes, locale)
			mu.Lock()
			out[c.ID] = res
			mu.Unlock()
		}(card)
	}
	wg.Wait()
	return out
}
