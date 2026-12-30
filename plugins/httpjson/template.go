package httpjson

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var bracketIndexRe = regexp.MustCompile(`\[(\d+)\]`)

// splitPath converts a dotted or bracket path "a.b[0].c" / "a.b.0.c" / "$.a" -> ["a","b","0","c"].
func splitPath(path string) []string {
	text := strings.TrimSpace(path)
	if text == "" || text == "$" || text == "." {
		return nil
	}
	text = strings.TrimPrefix(text, "$")
	text = strings.TrimLeft(text, ".")
	text = bracketIndexRe.ReplaceAllString(text, `.$1`)
	text = strings.ReplaceAll(text, "[", ".")
	text = strings.ReplaceAll(text, "]", "")
	parts := []string{}
	for _, p := range strings.Split(text, ".") {
		if p != "" {
			parts = append(parts, p)
		}
	}
	return parts
}

func resolvePath(node any, path string) (any, bool) {
	cur := node
	for _, part := range splitPath(path) {
		switch n := cur.(type) {
		case map[string]any:
			v, ok := n[part]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(n) {
				return nil, false
			}
			cur = n[idx]
		default:
			return nil, false
		}
	}
	return cur, true
}

// fieldTokens converts "a.b[0].c" into lookup tokens ["a", "b", "0", "c"].
func fieldTokens(expr string) []string {
	return splitPath(expr)
}

func lookupIn(root any, tokens []string) (any, bool) {
	if len(tokens) == 0 {
		return root, true
	}
	cur := root
	for _, t := range tokens {
		switch n := cur.(type) {
		case map[string]any:
			v, ok := n[t]
			if !ok {
				return nil, false
			}
			cur = v
		case []any:
			idx, err := strconv.Atoi(t)
			if err != nil || idx < 0 || idx >= len(n) {
				return nil, false
			}
			cur = n[idx]
		default:
			return nil, false
		}
	}
	return cur, true
}

func toNum(v any) (float64, bool) {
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
		s := strings.ReplaceAll(strings.TrimSuffix(strings.TrimSpace(n), "%"), ",", "")
		f, err := strconv.ParseFloat(s, 64)
		if err != nil {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func plain(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case bool:
		if x {
			return "true"
		}
		return "false"
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		if math.Trunc(x) == x && math.Abs(x) < 1e15 {
			return strconv.FormatInt(int64(x), 10)
		}
		if math.Abs(x) >= 1e-6 {
			s := strconv.FormatFloat(x, 'f', 6, 64)
			s = strings.TrimRight(s, "0")
			return strings.TrimRight(s, ".")
		}
		return strconv.FormatFloat(x, 'e', 2, 64)
	case map[string]any, []any:
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(x)
		return strings.TrimSpace(buf.String())
	case string:
		return x
	default:
		return fmt.Sprint(x)
	}
}

// formatNumber formats a numeric value using a format-spec subset:
// [sign][0][width][,][.precision][f|d|%|e|g|s].
func formatNumber(num float64, spec string) string {
	rest := spec
	sign := ""
	if strings.HasPrefix(rest, "+") || strings.HasPrefix(rest, "-") || strings.HasPrefix(rest, " ") {
		sign = rest[:1]
		rest = rest[1:]
	}
	zeroPad := false
	if strings.HasPrefix(rest, "0") {
		zeroPad = true
		rest = rest[1:]
	}
	width := 0
	i := 0
	for i < len(rest) && rest[i] >= '0' && rest[i] <= '9' {
		width = width*10 + int(rest[i]-'0')
		i++
	}
	rest = rest[i:]
	comma := false
	if strings.HasPrefix(rest, ",") {
		comma = true
		rest = rest[1:]
	}
	prec := -1
	if strings.HasPrefix(rest, ".") {
		k := 1
		for k < len(rest) && rest[k] >= '0' && rest[k] <= '9' {
			k++
		}
		if k > 1 {
			prec, _ = strconv.Atoi(rest[1:k])
		}
		rest = rest[k:]
	}
	typ := ""
	if len(rest) > 0 {
		typ = string(rest[0])
	}

	var body string
	switch typ {
	case "%":
		p := prec
		if p < 0 {
			p = 6
		}
		body = strconv.FormatFloat(num*100, 'f', p, 64) + "%"
	case "e", "E":
		p := prec
		if p < 0 {
			p = 6
		}
		body = strconv.FormatFloat(num, byte(typ[0]), p, 64)
	case "d":
		body = strconv.FormatInt(int64(num), 10)
	case "g", "G", "s":
		p := prec
		if p < 0 {
			p = -1
		}
		body = strconv.FormatFloat(num, 'g', p, 64)
	default: // "f" or unspecified precision-number formatting
		p := prec
		if p < 0 {
			p = 6
		}
		body = strconv.FormatFloat(num, 'f', p, 64)
	}

	if comma {
		body = addCommas(body)
	}
	if sign == "+" && !strings.HasPrefix(body, "-") {
		body = "+" + body
	} else if sign == " " && !strings.HasPrefix(body, "-") {
		body = " " + body
	}
	if width > len(body) {
		padChar := byte(' ')
		if zeroPad {
			padChar = '0'
			if strings.HasPrefix(body, "+") || strings.HasPrefix(body, "-") {
				body = string(body[0]) + strings.Repeat("0", width-len(body)) + body[1:]
				return body
			}
		}
		body = strings.Repeat(string(padChar), width-len(body)) + body
	}
	return body
}

func addCommas(s string) string {
	suffix := ""
	if i := strings.IndexByte(s, '.'); i >= 0 {
		suffix = s[i:]
		s = s[:i]
	} else if i := strings.IndexByte(s, '%'); i >= 0 {
		suffix = s[i:]
		s = s[:i]
	}
	neg := strings.HasPrefix(s, "-") || strings.HasPrefix(s, "+")
	prefix := ""
	if neg {
		prefix = s[:1]
		s = s[1:]
	}
	if len(s) <= 3 {
		return prefix + s + suffix
	}
	var b strings.Builder
	rem := len(s) % 3
	if rem == 0 {
		rem = 3
	}
	b.WriteString(s[:rem])
	for i := rem; i < len(s); i += 3 {
		b.WriteByte(',')
		b.WriteString(s[i : i+3])
	}
	return prefix + b.String() + suffix
}

func showValue(v any, spec string) string {
	if spec != "" {
		if num, ok := toNum(v); ok {
			return formatNumber(num, spec)
		}
	}
	return plain(v)
}

func resolveExpr(expr string, data, focus any, gaps *[]string) (any, bool) {
	expr = strings.TrimSpace(expr)
	if expr == "." || expr == "" {
		return focus, true
	}
	tokens := fieldTokens(expr)
	if len(tokens) == 0 {
		return focus, true
	}
	first := tokens[0]
	// Lookup rule: look up bare name in data first, then focus.
	for _, root := range []any{data, focus} {
		if m, ok := root.(map[string]any); ok {
			if v, exists := m[first]; exists {
				val, ok2 := lookupIn(v, tokens[1:])
				if !ok2 {
					*gaps = append(*gaps, strings.Join(tokens[1:], "."))
				}
				return val, ok2
			}
		} else if l, ok := root.([]any); ok {
			if idx, err := strconv.Atoi(first); err == nil && idx >= 0 && idx < len(l) {
				val, ok2 := lookupIn(l[idx], tokens[1:])
				if !ok2 {
					*gaps = append(*gaps, expr)
				}
				return val, ok2
			}
		}
	}
	*gaps = append(*gaps, expr)
	return nil, false
}

// renderTemplate renders a template with {path}, {a.b[0].c:,.0f}, {.} and {{ }} escapes.
func renderTemplate(tpl string, data, focus any) (string, []string, error) {
	var b strings.Builder
	gaps := []string{}
	runes := []rune(tpl)
	for i := 0; i < len(runes); {
		if runes[i] == '{' {
			if i+1 < len(runes) && runes[i+1] == '{' {
				b.WriteRune('{')
				i += 2
				continue
			}
			j := i + 1
			for j < len(runes) && runes[j] != '}' {
				j++
			}
			if j >= len(runes) {
				return "", gaps, fmt.Errorf("unmatched '{'")
			}
			inner := string(runes[i+1 : j])
			field := inner
			spec := ""
			if c := strings.IndexByte(inner, ':'); c >= 0 {
				field = inner[:c]
				spec = inner[c+1:]
			}
			if field == "." {
				b.WriteString(showValue(focus, spec))
			} else {
				val, ok := resolveExpr(field, data, focus, &gaps)
				if ok {
					b.WriteString(showValue(val, spec))
				}
			}
			i = j + 1
			continue
		}
		if runes[i] == '}' {
			if i+1 < len(runes) && runes[i+1] == '}' {
				b.WriteByte('}')
				i += 2
				continue
			}
			return "", gaps, fmt.Errorf("single '}' in template")
		}
		b.WriteRune(runes[i])
		i++
	}
	return b.String(), gaps, nil
}

// listFields produces the flat path/sample list for the preview field browser.
func listFields(node any, prefix string, out *[]map[string]string, depth int) {
	if len(*out) >= 200 || depth > 6 {
		return
	}
	switch n := node.(type) {
	case map[string]any:
		keys := make([]string, 0, len(n))
		for k := range n {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			child := k
			if prefix != "" {
				child = prefix + "." + k
			}
			switch n[k].(type) {
			case map[string]any, []any:
				listFields(n[k], child, out, depth+1)
			default:
				sample := plain(n[k])
				r := []rune(sample)
				if len(r) > 40 {
					sample = string(r[:39]) + "…"
				}
				*out = append(*out, map[string]string{"path": child, "sample": sample})
			}
			if len(*out) >= 200 {
				return
			}
		}
	case []any:
		for i, v := range n {
			if i >= 8 {
				break
			}
			child := fmt.Sprintf("%s[%d]", prefix, i)
			switch v.(type) {
			case map[string]any, []any:
				listFields(v, child, out, depth+1)
			default:
				*out = append(*out, map[string]string{"path": child, "sample": plain(v)})
			}
		}
	}
}
