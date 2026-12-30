package plugin

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"text/template"
	"unicode/utf8"

	"github.com/inkandcoin/ihub/internal/i18n"
)

// cliGenericNoiseKeys are high-noise transport/diagnostic fields omitted from generic summaries.
var cliGenericNoiseKeys = map[string]bool{
	"pid": true, "pid_alive": true, "ts": true, "config_path": true,
	"state_path": true, "mount_table": true, "mountpoint_resolved": true,
}

// renderCLIText picks human-friendly output for result.text while `data` always keeps full JSON.
// Priority: plugin-provided text_field -> format template -> generic structured view -> raw text.
func renderCLIText(format, textField string, raw []byte, data any, asJSON bool, locale string) string {
	if asJSON {
		if data != nil {
			return prettyJSONNoEscape(data)
		}
		return string(raw)
	}

	if textField != "-" {
		key := textField
		if key == "" {
			key = "text"
		}
		if v := lookupCLIPath(data, strings.Split(key, ".")...); v != nil {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return s
			}
		}
	}

	if strings.TrimSpace(format) != "" {
		if rendered, ok := renderCLITemplate(format, data); ok && strings.TrimSpace(rendered) != "" {
			return strings.TrimRight(rendered, "\n")
		}
	}

	if data != nil {
		if s := formatGenericCLIText(data, locale); strings.TrimSpace(s) != "" {
			return s
		}
	}
	return string(raw)
}

func lookupCLIPath(v any, parts ...string) any {
	cur := v
	for _, part := range parts {
		if part == "" {
			continue
		}
		switch node := cur.(type) {
		case map[string]any:
			val, ok := node[part]
			if !ok {
				return nil
			}
			cur = val
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil
			}
			cur = node[idx]
		default:
			return nil
		}
	}
	return cur
}

// renderCLITemplate runs Go text/template with safe helpers.
// Bare `{{field.path}}` placeholders (legacy shorthand) are rewritten to safe `get` lookups so
// they also work with missing keys and mix freely with `{{ range .items }}` / `{{ if ... }}` blocks.
func renderCLITemplate(format string, data any) (string, bool) {
	norm := formatPlaceholder.ReplaceAllStringFunc(format, func(match string) string {
		sub := formatPlaceholder.FindStringSubmatch(match)
		expr := strings.TrimSpace(sub[1])
		if expr == "json" {
			return "{{ json . }}"
		}
		switch expr {
		case "end", "else", "if", "range", "with", "template", "block", "define", "break", "continue":
			return match
		}
		if cliTemplateBarePathRe.MatchString(expr) {
			parts := strings.Split(expr, ".")
			quoted := make([]string, len(parts))
			for i, p := range parts {
				quoted[i] = strconv.Quote(p)
			}
			return "{{ get . " + strings.Join(quoted, " ") + " }}"
		}
		return match
	})

	funcs := template.FuncMap{
		"get":     lookupCLIPath,
		"join":    cliTemplateJoin,
		"trunc":   cliTemplateTrunc,
		"default": cliTemplateDefault,
		"json":    prettyJSONNoEscape,
		"bytesH":  humanBytesText,
		"first":   cliTemplateFirst,
	}
	tmpl, err := template.New("cli-format").Option("missingkey=zero").Funcs(funcs).Parse(norm)
	if err != nil {
		return "", false
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return "", false
	}
	out := strings.ReplaceAll(buf.String(), "<no value>", "")
	return out, true
}

var cliTemplateBarePathRe = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)*$`)

func cliToSlice(v any) []any {
	if v == nil {
		return nil
	}
	if s, ok := v.([]any); ok {
		return s
	}
	rv := reflect.ValueOf(v)
	if rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {
		out := make([]any, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			out[i] = rv.Index(i).Interface()
		}
		return out
	}
	return []any{v}
}

func cliTemplateJoin(sep string, v any) string {
	items := cliToSlice(v)
	parts := make([]string, 0, len(items))
	for _, it := range items {
		parts = append(parts, formatCLIScalar(it))
	}
	return strings.Join(parts, sep)
}

func cliTemplateTrunc(n int, v any) string {
	s := formatCLIScalar(v)
	r := []rune(s)
	if n > 0 && len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func cliTemplateDefault(def any, v any) any {
	if v == nil {
		return def
	}
	if s, ok := v.(string); ok && strings.TrimSpace(s) == "" {
		return def
	}
	return v
}

func cliTemplateFirst(n int, v any) []any {
	items := cliToSlice(v)
	if n < 0 || n >= len(items) {
		return items
	}
	return items[:n]
}

func humanBytesText(v any) string {
	var f float64
	switch n := v.(type) {
	case int:
		f = float64(n)
	case int64:
		f = float64(n)
	case float64:
		f = n
	default:
		if p, err := strconv.ParseFloat(formatCLIScalar(v), 64); err == nil {
			f = p
		} else {
			return ""
		}
	}
	units := []string{"B", "KB", "MB", "GB", "TB", "PB"}
	idx := 0
	for f >= 1024 && idx < len(units)-1 {
		f /= 1024
		idx++
	}
	if idx == 0 {
		return fmt.Sprintf("%.0f %s", f, units[idx])
	}
	rounded := math.Round(f*10) / 10
	return strconv.FormatFloat(rounded, 'f', -1, 64) + " " + units[idx]
}

// --- Generic smart pretty view (fallback when neither text_field nor format matches) ---

func formatGenericCLIText(data any, locale string) string {
	return strings.TrimRight(renderGenericNode(data, 0, locale), "\n")
}

func renderGenericNode(v any, depth int, locale string) string {
	pad := strings.Repeat("  ", depth)
	switch node := v.(type) {
	case nil:
		return ""
	case map[string]any:
		return renderGenericMap(node, depth, locale)
	case []any:
		return renderGenericSlice(node, depth, locale)
	case bool:
		if node {
			return "✓"
		}
		return "✗"
	default:
		return pad + formatCLIScalar(v)
	}
}

func isGenericSkippableValue(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case []any:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	default:
		return false
	}
}

func renderGenericMap(m map[string]any, depth int, locale string) string {
	if depth >= 4 {
		return strings.Repeat("  ", depth) + prettyJSONCompact(m)
	}
	type kv struct {
		k string
		v any
	}
	var scalars, nested []kv
	for k, val := range m {
		if (k == "ok") || cliGenericNoiseKeys[k] || isGenericSkippableValue(val) {
			continue
		}
		switch val.(type) {
		case map[string]any, []any:
			nested = append(nested, kv{k, val})
		default:
			scalars = append(scalars, kv{k, val})
		}
	}
	sort.Slice(scalars, func(i, j int) bool { return scalars[i].k < scalars[j].k })
	sort.Slice(nested, func(i, j int) bool { return nested[i].k < nested[j].k })

	var b strings.Builder
	pad := strings.Repeat("  ", depth)
	if len(scalars) == 0 && len(nested) == 0 {
		return pad + i18n.T(locale, "cli.output.empty")
	}
	for _, item := range scalars {
		valStr := ""
		switch s := item.v.(type) {
		case bool:
			if s {
				valStr = "✓"
			} else {
				valStr = "✗"
			}
		default:
			valStr = formatCLIScalar(s)
		}
		b.WriteString(pad + item.k + ": " + valStr + "\n")
	}
	inlineTagKeys := map[string]bool{"tags": true, "keywords": true, "labels": true}
	for _, item := range nested {
		if arr, ok := item.v.([]any); ok && inlineTagKeys[item.k] && isShortScalarList(arr) {
			b.WriteString(pad + item.k + ": " + cliTemplateJoin(", ", arr) + "\n")
			continue
		}
		b.WriteString(pad + item.k + ":\n")
		inner := renderGenericNode(item.v, depth+1, locale)
		if strings.TrimSpace(inner) != "" {
			b.WriteString(inner + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func isShortScalarList(arr []any) bool {
	if len(arr) == 0 || len(arr) > 8 {
		return false
	}
	for _, item := range arr {
		switch v := item.(type) {
		case string:
			if utf8.RuneCountInString(v) > 20 {
				return false
			}
		case float64, int, bool:
		default:
			return false
		}
	}
	return true
}

func renderGenericSlice(arr []any, depth int, locale string) string {
	pad := strings.Repeat("  ", depth)
	if len(arr) == 0 {
		return pad + i18n.T(locale, "cli.output.empty")
	}
	if depth >= 4 {
		return pad + prettyJSONCompact(arr)
	}

	// 1. Array of [label, value] pairs -> aligned key/value lines.
	if allPairs := true; len(arr) > 0 {
		for _, item := range arr {
			pair, ok := item.([]any)
			if !ok || len(pair) != 2 || pair[0] == nil || pair[1] == nil {
				allPairs = false
				break
			}
		}
		if allPairs {
			maxW := 0
			labels := make([]string, len(arr))
			for i, item := range arr {
				pair := item.([]any)
				labels[i] = formatCLIScalar(pair[0])
				if w := displayWidth(labels[i]); w > maxW {
					maxW = w
				}
			}
			var b strings.Builder
			for i, item := range arr {
				pair := item.([]any)
				gap := maxW - displayWidth(labels[i]) + 2
				if gap < 2 {
					gap = 2
				}
				b.WriteString(pad + labels[i] + strings.Repeat(" ", gap) + formatCLIScalar(pair[1]) + "\n")
			}
			return strings.TrimRight(b.String(), "\n")
		}
	}

	// 2. String array -> numbered list (great for definitions / headlines).
	allStrings := true
	for _, item := range arr {
		if _, ok := item.(string); !ok {
			allStrings = false
			break
		}
	}
	if allStrings {
		var b strings.Builder
		for i, item := range arr {
			b.WriteString(fmt.Sprintf("%s%d. %s\n", pad, i+1, item))
		}
		return strings.TrimRight(b.String(), "\n")
	}

	// 3. Object array -> one compact summary line per item.
	var b strings.Builder
	for i, item := range arr {
		if m, ok := item.(map[string]any); ok {
			b.WriteString(pad + "- " + summarizeGenericObject(m) + "\n")
			continue
		}
		b.WriteString(fmt.Sprintf("%s%d. %s\n", pad, i+1, strings.TrimSpace(renderGenericNode(item, 0, locale))))
	}
	return strings.TrimRight(b.String(), "\n")
}

var genericPrimaryFields = []string{"name", "title", "preview", "content", "summary", "word", "message", "text"}

func summarizeGenericObject(m map[string]any) string {
	parts := []string{}
	used := map[string]bool{}
	for _, pk := range genericPrimaryFields {
		if v, ok := m[pk]; ok && v != nil {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				parts = append(parts, strings.Join(strings.Fields(s), " "))
				used[pk] = true
				break
			}
		}
	}
	extra := 0
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if used[k] || k == "ok" || cliGenericNoiseKeys[k] || isGenericSkippableValue(m[k]) {
			continue
		}
		switch v := m[k].(type) {
		case string:
			if strings.TrimSpace(v) == "" || strings.Contains(v, "://") || len(v) > 48 {
				continue
			}
			parts = append(parts, k+"="+v)
			extra++
		case bool, int, float64:
			parts = append(parts, k+"="+formatCLIScalar(v))
			extra++
		}
		if extra >= 4 {
			break
		}
	}
	if len(parts) == 0 {
		return prettyJSONCompact(m)
	}
	return strings.Join(parts, " · ")
}

func prettyJSONCompact(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return fmt.Sprint(v)
	}
	return strings.TrimRight(buf.String(), "\n")
}

func displayWidth(s string) int {
	w := 0
	for _, r := range s {
		if r >= 0x2E80 || (r >= 0x1100 && r <= 0x115F) {
			w += 2
		} else {
			w++
		}
	}
	return w
}
