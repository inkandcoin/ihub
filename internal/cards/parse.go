package cards

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

const (
	maxEntries     = 160
	maxGroups      = 24
	maxMappings    = 8
	maxWidgets     = 4
	maxRules       = 8
	maxHeaders     = 8
	iconCDN        = "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons"
	defaultSvcTTL  = 300
	defaultLinkTTL = 3600
)

var (
	slugRe   = regexp.MustCompile(`[^a-z0-9]+`)
	slugIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,47}$`)
	pathRe   = regexp.MustCompile(`^[A-Za-z0-9_\-]+(\.[A-Za-z0-9_\-]+)*$`)
	envRe    = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}`)
)

func strField(v any, limit int) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	s = strings.TrimSpace(s)
	return clipRunes(s, limit)
}

func clipRunes(s string, n int) string {
	if n <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func clipSummary(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit-1]) + "…"
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asSlice(v any) []any {
	s, _ := v.([]any)
	return s
}

func asBool(v any, def bool) bool {
	b, ok := v.(bool)
	if ok {
		return b
	}
	return def
}

func asInt(v any, def int) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return def
	}
}

func httpURL(v any) string {
	s := strField(v, 500)
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") {
		return s
	}
	return ""
}

func slugify(name string) string {
	raw := strings.ToLower(strings.TrimSpace(name))
	slug := strings.Trim(slugRe.ReplaceAllString(raw, "-"), "-")
	if len(slug) > 40 {
		slug = slug[:40]
	}
	if slug != "" {
		return slug
	}
	sum := sha1.Sum([]byte(raw))
	return "x-" + hex.EncodeToString(sum[:])[:8]
}

func stripUserinfo(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = nil
	return u.String()
}

func safeURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

func resolveIcon(raw string) string {
	text := strings.TrimSpace(raw)
	low := strings.ToLower(text)
	if strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") || strings.HasPrefix(low, "data:") {
		return text
	}
	if idx := strings.LastIndex(text, "."); idx > 0 {
		stem := text[:idx]
		ext := strings.ToLower(text[idx+1:])
		if stem != "" && !strings.Contains(stem, "/") && (ext == "png" || ext == "svg" || ext == "webp") {
			return fmt.Sprintf("%s/%s/%s.%s", iconCDN, ext, stem, ext)
		}
	}
	return ""
}

func expandEnv(value string, env map[string]string) string {
	return envRe.ReplaceAllStringFunc(value, func(match string) string {
		name := envRe.FindStringSubmatch(match)[1]
		if v := os.Getenv(name); v != "" {
			return v
		}
		if v, ok := env[name]; ok && v != "" {
			return v
		}
		return match
	})
}

type presetSpec struct {
	url                string
	keyHeader          string // "Header:body with {key}" or "Header"
	tokenFromPassword  bool
	tlsSelfSigned      bool
	transform          string
	basicAuth          bool
	mappings           []Mapping
}

var widgetPresets = map[string]presetSpec{
	"customapi": {url: "{url}"},
	"http":      {url: "{url}"},
	"proxmox": {
		url:               "{url}/api2/json/cluster/resources",
		keyHeader:         "Authorization:PVEAPIToken={username}={key}",
		tokenFromPassword: true,
		tlsSelfSigned:     true,
		transform:         "proxmox",
		mappings: []Mapping{
			{Field: "agg.vms", Label: "@labels.vms", I18n: "@labels.vms"},
			{Field: "agg.cts", Label: "@labels.containers", I18n: "@labels.containers"},
			{Field: "agg.cpu", Label: "CPU", Format: "percent"},
			{Field: "agg.mem", Label: "@labels.memory", Format: "percent", I18n: "@labels.memory"},
		},
	},
	"traefik": {
		url: "{url}/api/overview",
		mappings: []Mapping{
			{Field: "http.routers.total", Label: "@labels.routers", I18n: "@labels.routers"},
			{Field: "http.services.total", Label: "@labels.services", I18n: "@labels.services"},
			{Field: "http.middlewares.total", Label: "@labels.middlewares", I18n: "@labels.middlewares"},
		},
	},
	"adguard": {
		url:       "{url}/control/stats",
		basicAuth: true,
		transform: "adguard",
		mappings: []Mapping{
			{Field: "num_dns_queries", Label: "@labels.queries", I18n: "@labels.queries"},
			{Field: "num_blocked_filtering", Label: "@labels.blocked", I18n: "@labels.blocked"},
			{Field: "agg.filtered", Label: "@labels.filtered", I18n: "@labels.filtered"},
			{Field: "agg.latency_ms", Label: "@labels.latency", Format: "ms", I18n: "@labels.latency"},
		},
	},
}

func localizeLabel(label string, locale string) string {
	if strings.HasPrefix(label, "@") {
		return ct(locale, strings.TrimPrefix(label, "@"), nil)
	}
	return label
}

func parseMappings(raw any, locale string) []Mapping {
	out := []Mapping{}
	if list := asSlice(raw); list != nil {
		for i, item := range list {
			if i >= maxMappings {
				break
			}
			m := asMap(item)
			if m == nil {
				continue
			}
			path := strField(m["field"], 200)
			if !pathRe.MatchString(path) {
				continue
			}
			label := strField(m["label"], 16)
			if label == "" {
				parts := strings.Split(path, ".")
				label = parts[len(parts)-1]
			}
			fmtStr := strings.ToLower(strField(m["format"], 12))
			switch fmtStr {
			case "text", "percent", "bytes", "ms", "date", "duration":
			default:
				fmtStr = "text"
			}
			mp := Mapping{Field: path, Label: label, Unit: strField(m["unit"], 6), Format: fmtStr}
			if strings.HasPrefix(label, "@") {
				mp.I18n = label
				mp.Label = localizeLabel(label, locale)
			}
			out = append(out, mp)
		}
	} else if m := asMap(raw); m != nil {
		// Deterministic order for map-form mappings is not guaranteed in YAML maps, but sorted keys keep output stable.
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sortStrings(keys)
		for _, label := range keys {
			if len(out) >= maxMappings {
				break
			}
			path := strings.TrimSpace(strField(m[label], 200))
			if pathRe.MatchString(path) {
				out = append(out, Mapping{Field: path, Label: clipRunes(label, 16), Unit: "", Format: "text"})
			}
		}
	}
	return out
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

var (
	numericOps = map[string]bool{"gt": true, "gte": true, "lt": true, "lte": true, "eq": true, "ne": true, "between": true, "outside": true}
	stringOps  = map[string]bool{"equals": true, "includes": true, "startsWith": true, "endsWith": true, "regex": true}
)

var levelMap = map[string]string{
	"good": "ok", "ok": "ok", "warn": "warn", "warning": "warn",
	"danger": "alert", "alert": "alert", "bad": "alert",
}

func parseRules(raw any) []Rule {
	out := []Rule{}
	m := asMap(raw)
	if m == nil {
		return out
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sortStrings(keys)
	for idx, name := range keys {
		if idx >= maxMappings {
			break
		}
		spec := asMap(m[name])
		if spec == nil {
			continue
		}
		vo := asBool(spec["valueOnly"], false)
		for _, group := range []struct {
			kind string
			ops  map[string]bool
		}{{"numeric", numericOps}, {"string", stringOps}} {
			for i, item := range asSlice(spec[group.kind]) {
				if i >= maxRules {
					break
				}
				r := asMap(item)
				if r == nil {
					continue
				}
				level := levelMap[strings.ToLower(strField(r["level"], 8))]
				when := strField(r["when"], 16)
				if level != "" && group.ops[when] {
					out = append(out, Rule{
						Field:     clipRunes(name, 200),
						When:      when,
						Value:     r["value"],
						Status:    level,
						Key:       group.kind,
						ValueOnly: vo,
					})
				}
			}
		}
	}
	return out
}

func resolveWidget(raw map[string]any, locale string, warnings *[]string, label string) *Widget {
	wtype := strings.ToLower(strField(raw["type"], 32))
	if wtype == "" {
		*warnings = append(*warnings, ct(locale, "warn.widget_no_type", nil)+" ("+label+")")
		return nil
	}
	preset, ok := widgetPresets[wtype]
	if !ok {
		*warnings = append(*warnings, ct(locale, "warn.widget_unknown", nil)+": "+wtype+" ("+label+")")
		return nil
	}
	baseURL := strings.TrimRight(strField(raw["url"], 500), "/")
	username := strField(raw["username"], 120)
	password := strField(raw["password"], 300)
	key := strField(raw["key"], 300)
	if key == "" {
		key = strField(raw["apiKey"], 300)
	}
	if key == "" && preset.tokenFromPassword {
		key = password
	}
	slug := strField(raw["slug"], 80)
	node := strField(raw["node"], 80)
	lat := strField(raw["lat"], 20)
	lon := strField(raw["lon"], 20)
	if lon == "" {
		lon = strField(raw["lng"], 20)
	}
	symbol := strField(raw["symbol"], 40)
	if symbol == "" {
		symbol = strField(raw["ticker"], 40)
	}

	target := preset.url
	repl := strings.NewReplacer(
		"{url}", baseURL, "{key}", key, "{slug}", slug,
		"{node}", node, "{lat}", lat, "{lon}", lon, "{symbol}", symbol,
	)
	target = repl.Replace(target)

	headers := map[string]string{}
	if hm := asMap(raw["headers"]); hm != nil {
		count := 0
		for k, v := range hm {
			if count >= maxHeaders {
				break
			}
			ks, ok := v.(string)
			if !ok {
				continue
			}
			if trimmed := strings.TrimSpace(k); trimmed != "" {
				headers[trimmed] = strings.TrimSpace(ks)
				count++
			}
		}
	}
	if preset.keyHeader != "" && key != "" {
		header, body, hasColon := strings.Cut(preset.keyHeader, ":")
		lowerKeys := map[string]bool{}
		for k := range headers {
			lowerKeys[strings.ToLower(k)] = true
		}
		if !lowerKeys[strings.ToLower(strings.TrimSpace(header))] {
			if hasColon {
				body = strings.ReplaceAll(body, "{key}", key)
				body = strings.ReplaceAll(body, "{username}", username)
				headers[strings.TrimSpace(header)] = strings.TrimSpace(body)
			} else {
				headers[strings.TrimSpace(header)] = key
			}
		}
	}

	var auth *BasicAuth
	if preset.basicAuth && username != "" {
		auth = &BasicAuth{Username: username, Password: password}
	}

	presetMappings := preset.mappings
	mappings := parseMappings(raw["mappings"], locale)
	if len(mappings) == 0 {
		mappings = parseMappings(raw["fields"], locale)
	}
	if len(mappings) == 0 {
		for _, pm := range presetMappings {
			pmCopy := pm
			pmCopy.Label = localizeLabel(pm.Label, locale)
			mappings = append(mappings, pmCopy)
		}
	}
	if fieldsList := asSlice(raw["fields"]); len(fieldsList) > 0 && len(presetMappings) > 0 {
		wanted := map[string]bool{}
		for _, item := range fieldsList {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				wanted[strings.ToLower(strings.TrimSpace(s))] = true
			}
		}
		if len(wanted) > 0 {
			filtered := []Mapping{}
			for _, m := range mappings {
				if wanted[strings.ToLower(m.Label)] || wanted[strings.ToLower(m.Field)] {
					filtered = append(filtered, m)
				}
			}
			mappings = filtered
		}
	}

	timeout := asInt(raw["timeout"], 6)
	insecure := preset.tlsSelfSigned
	if b, ok := raw["insecureTLS"].(bool); ok {
		insecure = b
	}

	return &Widget{
		Type:       wtype,
		URL:        target,
		Node:       node,
		Transform:  preset.transform,
		Headers:    headers,
		Auth:       auth,
		Mappings:   mappings,
		Rules:      parseRules(raw["highlight"]),
		Refresh:    asInt(raw["refresh"], 0),
		Timeout:    timeout,
		HideErrors: asBool(raw["hideErrors"], false),
		Insecure:   insecure,
	}
}

func entryFrom(name string, propsRaw any, kind KindSpec, locale string, warnings *[]string) *Entry {
	props := asMap(propsRaw)
	if list := asSlice(propsRaw); list != nil {
		var head map[string]any
		for _, item := range list {
			if m := asMap(item); m != nil {
				head = m
				break
			}
		}
		if head == nil {
			return nil
		}
		props = head
	}
	if props == nil {
		return nil
	}
	if _, ok := props["groups"].([]any); ok {
		return nil
	}
	cid := strings.ToLower(strField(props["id"], 48))
	if cid == "" {
		cid = slugify(name)
	}
	if !slugIDRe.MatchString(cid) {
		*warnings = append(*warnings, fmt.Sprintf("%s: %s", ct(locale, "warn.bad_id", nil), cid))
		return nil
	}
	title := strField(name, 40)
	if title == "" {
		title = cid
	}
	statusStyle := strings.ToLower(strField(props["statusStyle"], 8))
	if statusStyle == "" {
		statusStyle = "dot"
	}
	ping := strField(props["ping"], 500)
	if ping == "" {
		ping = strField(props["href"], 500)
	}
	if ping == "" {
		ping = strField(props["href_lan"], 500)
	}
	if ping == "" {
		ping = strField(props["href_wan"], 500)
	}
	enabled := props["enabled"] == nil || asBool(props["enabled"], true)

	e := &Entry{
		ID:          cid,
		Title:       title,
		Href:        stripUserinfo(strField(props["href"], 500)),
		Description: strField(props["description"], 120),
		Icon:        strField(props["icon"], 200),
		Abbr:        strField(props["abbr"], 4),
		Enabled:     enabled,
		Ping:        ping,
		Monitor:     httpURL(props["siteMonitor"]),
		Widgets:     []Widget{},
		StatusStyle: statusStyle,
		ProxmoxNode: strField(props["proxmoxNode"], 64),
		ProxmoxType: strings.ToLower(strField(props["proxmoxType"], 16)),
	}
	if vmid := strField(props["proxmoxVMID"], 32); vmid != "" {
		e.ProxmoxVMID = vmid
	} else if n, ok := props["proxmoxVMID"].(int); ok {
		e.ProxmoxVMID = strconv.Itoa(n)
	}
	if kind.Key == KindLinks {
		e.HrefLAN = stripUserinfo(strField(props["href_lan"], 500))
		e.HrefWAN = stripUserinfo(strField(props["href_wan"], 500))
	}
	if kind.Widgets {
		rawWidgets := []map[string]any{}
		if w := asMap(props["widget"]); w != nil {
			rawWidgets = append(rawWidgets, w)
		}
		for i, w := range asSlice(props["widgets"]) {
			if i >= maxWidgets {
				break
			}
			if m := asMap(w); m != nil {
				rawWidgets = append(rawWidgets, m)
			}
		}
		for _, rw := range rawWidgets {
			if w := resolveWidget(rw, locale, warnings, title); w != nil {
				e.Widgets = append(e.Widgets, *w)
			}
		}
	}
	return e
}

// Load reads a services.yaml or links.yaml file in homepage format.
func Load(root string, kind Kind, locale string) Config {
	spec := Spec(kind)
	path := filepath.Join(root, spec.FileName)
	cfg := Config{Groups: []Group{}, Warnings: []string{}, Path: path}
	raw, err := os.ReadFile(path)
	if err != nil {
		return cfg
	}
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	docs := []any{}
	for {
		var doc any
		err := dec.Decode(&doc)
		if err == io.EOF {
			break
		}
		if err != nil {
			cfg.Warnings = append(cfg.Warnings, err.Error())
			return cfg
		}
		if doc != nil {
			docs = append(docs, doc)
		}
	}

	seen := map[string]bool{}
	total := 0
	addGroup := func(name string, rawItems any, onlyIcons bool) {
		entries := []Entry{}
		for _, item := range asSlice(rawItems) {
			if total >= maxEntries {
				cfg.Warnings = append(cfg.Warnings, ct(locale, "warn.too_many", nil))
				break
			}
			m := asMap(item)
			if m == nil {
				continue
			}
			keys := make([]string, 0, len(m))
			for k := range m {
				keys = append(keys, k)
			}
			sortStrings(keys)
			for _, label := range keys {
				e := entryFrom(strField(label, 40), m[label], spec, locale, &cfg.Warnings)
				if e == nil {
					continue
				}
				if seen[e.ID] {
					cfg.Warnings = append(cfg.Warnings, ct(locale, "warn.duplicate", nil)+": "+e.ID)
					continue
				}
				seen[e.ID] = true
				e.Group = name
				e.IconsOnly = onlyIcons
				entries = append(entries, *e)
				total++
			}
		}
		if len(entries) > 0 {
			cfg.Groups = append(cfg.Groups, Group{Name: name, Entries: entries})
		}
	}

	globalIconsOnly := false
	for _, doc := range docs {
		if list := asSlice(doc); list != nil {
			for gi, g := range list {
				if gi >= maxGroups {
					break
				}
				gm := asMap(g)
				if gm == nil {
					continue
				}
				keys := make([]string, 0, len(gm))
				for k := range gm {
					keys = append(keys, k)
				}
				sortStrings(keys)
				for _, name := range keys {
					addGroup(clipRunes(name, 24), gm[name], false)
				}
			}
		} else if m := asMap(doc); m != nil {
			if m["iconsOnly"] != nil {
				globalIconsOnly = globalIconsOnly || asBool(m["iconsOnly"], false)
			}
			if gl := asSlice(m["groups"]); gl != nil {
				for gi, g := range gl {
					if gi >= maxGroups {
						break
					}
					gm := asMap(g)
					if gm == nil {
						continue
					}
					gname := clipRunes(strField(gm["name"], 24), 24)
					items := gm[string(kind)]
					if kind == KindLinks && items == nil {
						items = gm["links"]
					}
					addGroup(gname, items, asBool(gm["iconsOnly"], false))
				}
			} else if el := asSlice(m["entries"]); el != nil {
				addGroup(clipRunes(strField(m["name"], 24), 24), el, false)
			}
		}
	}
	if globalIconsOnly {
		for gi := range cfg.Groups {
			for ei := range cfg.Groups[gi].Entries {
				cfg.Groups[gi].Entries[ei].IconsOnly = true
			}
		}
	}

	// Inherit Proxmox VM cards from the first configured Proxmox widget.
	if kind == KindServices {
		var pve *Widget
		for gi := range cfg.Groups {
			for ei := range cfg.Groups[gi].Entries {
				for wi := range cfg.Groups[gi].Entries[ei].Widgets {
					w := &cfg.Groups[gi].Entries[ei].Widgets[wi]
					if w.Type == "proxmox" && pve == nil {
						pve = w
					}
				}
			}
		}
		if pve != nil {
			pveBase := strings.TrimRight(strings.SplitN(pve.URL, "/api2/json", 2)[0], "/")
			for gi := range cfg.Groups {
				for ei := range cfg.Groups[gi].Entries {
					e := &cfg.Groups[gi].Entries[ei]
					if e.ProxmoxNode == "" || e.ProxmoxVMID == "" {
						continue
					}
					hasVM := false
					for _, w := range e.Widgets {
						if w.Type == "proxmox_vm" {
							hasVM = true
						}
					}
					if hasVM {
						continue
					}
					ptype := e.ProxmoxType
					vmKind := "qemu"
					if ptype == "qemu" || ptype == "lxc" {
						vmKind = ptype
					}
					fallback := ""
					if ptype != "qemu" && ptype != "lxc" {
						fallback = fmt.Sprintf("%s/api2/json/nodes/%s/lxc/%s/status/current", pveBase, e.ProxmoxNode, e.ProxmoxVMID)
					}
					headers := map[string]string{}
					for k, v := range pve.Headers {
						headers[k] = v
					}
					w := Widget{
						Type:        "proxmox_vm",
						URL:         fmt.Sprintf("%s/api2/json/nodes/%s/%s/%s/status/current", pveBase, e.ProxmoxNode, vmKind, e.ProxmoxVMID),
						FallbackURL: fallback,
						Headers:     headers,
						Auth:        pve.Auth,
						Mappings: []Mapping{
							{Field: "data.cpu", Label: "CPU", Format: "percent"},
							{Field: "data.mem", Label: ct(locale, "labels.memory", nil), Format: "bytes", I18n: "@labels.memory"},
						},
						Rules: []Rule{
							{Field: "data.status", When: "equals", Value: "stopped", Status: "warn", Key: "string", Silent: true},
							{Field: "data.status", When: "equals", Value: "running", Status: "ok", Key: "string", Silent: true},
						},
						Refresh:    pve.Refresh,
						Timeout:    pve.Timeout,
						HideErrors: pve.HideErrors,
						Insecure:   pve.Insecure,
					}
					e.Widgets = append(e.Widgets, w)
				}
			}
		}
	}
	return cfg
}

// FlatEntries flattens groups in order.
func FlatEntries(cfg Config) []Entry {
	out := []Entry{}
	for _, g := range cfg.Groups {
		out = append(out, g.Entries...)
	}
	return out
}

func pickPath(node any, path string) any {
	cur := node
	for _, part := range strings.Split(path, ".") {
		if cur == nil {
			return nil
		}
		switch n := cur.(type) {
		case map[string]any:
			v, ok := n[part]
			if !ok {
				return nil
			}
			cur = v
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(n) {
				return nil
			}
			cur = n[idx]
		default:
			return nil
		}
	}
	return cur
}

func toNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case bool:
		return 0, false
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case float64:
		return n, true
	case string:
		s := strings.TrimSuffix(strings.TrimSpace(n), "%")
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func displayVal(v any) string {
	switch x := v.(type) {
	case bool:
		if x {
			return "✓"
		}
		return "✗"
	case float64:
		s := strconv.FormatFloat(x, 'f', 2, 64)
		s = strings.TrimRight(s, "0")
		s = strings.TrimRight(s, ".")
		return s
	case int:
		return strconv.Itoa(x)
	case string:
		return clipRunes(strings.TrimSpace(x), 24)
	default:
		return ""
	}
}

func formatVal(v any, format, unit string) string {
	num, isNum := toNumber(v)
	switch format {
	case "percent":
		if !isNum {
			return displayVal(v)
		}
		if math.Abs(num) <= 1 {
			return fmt.Sprintf("%.0f%%", num*100)
		}
		return fmt.Sprintf("%.0f%%", num)
	case "bytes":
		if isNum {
			for _, cut := range []struct {
				v   float64
				suf string
			}{{1 << 30, "GiB"}, {1 << 20, "MiB"}, {1 << 10, "KiB"}} {
				if math.Abs(num) >= cut.v {
					return fmt.Sprintf("%.1f%s", num/cut.v, cut.suf)
				}
			}
			return fmt.Sprintf("%.0fB", num)
		}
	case "ms":
		if isNum {
			if math.Abs(num) < 10 {
				return fmt.Sprintf("%.1fms", num)
			}
			return fmt.Sprintf("%.0fms", num)
		}
	case "duration":
		if isNum {
			secs := int(num)
			m, s := secs/60, secs%60
			h, m := m/60, m%60
			if h != 0 {
				return fmt.Sprintf("%dh%02dm", h, m)
			}
			return fmt.Sprintf("%dm%02ds", m, s)
		}
	case "date":
		if isNum {
			return time.Unix(int64(num), 0).Local().Format("01-02 15:04")
		}
	}
	return displayVal(v) + unit
}
