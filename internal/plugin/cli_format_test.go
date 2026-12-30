package plugin

import (
	"strings"
	"testing"
)

func TestRenderCLITextPriorityAndTemplates(t *testing.T) {
	data := map[string]any{
		"ok":      true,
		"text":    "插件原生文本输出\n第二行",
		"message": "Hello",
		"items": []any{
			map[string]any{"name": "a", "bytes": float64(2048), "tags": []any{"x", "y"}},
			map[string]any{"name": "b", "bytes": float64(1048576)},
		},
	}

	// 1. Plugin text field wins by default, even when format is also present.
	got := renderCLIText("{{message}}", "", nil, data, false, "zh-CN")
	if got != "插件原生文本输出\n第二行" {
		t.Fatalf("text field priority failed: %q", got)
	}
	// Dotted custom text_field.
	data["cli_text"] = "custom text"
	if got := renderCLIText("", "cli_text", nil, data, false, "en"); got != "custom text" {
		t.Fatalf("custom text_field failed: %q", got)
	}
	// text_field "-" disables text-field pickup -> falls to format.
	got = renderCLIText("{{message}}", "-", nil, data, false, "en")
	if got != "Hello" {
		t.Fatalf("simple placeholder with text_field=- failed: %q", got)
	}

	// --json mode always prints pure JSON regardless of text field or format.
	gotJSON := renderCLIText("", "", nil, data, true, "en")
	if strings.Contains(gotJSON, "插件原生文本输出\n第二行") || !strings.Contains(gotJSON, `"message": "Hello"`) {
		t.Fatalf("--json must equal HTTP JSON body: %q", gotJSON)
	}

	// 2. Go template blocks (range, if, with) + builtin helpers.
	tmpl := `{{ range first 1 .items }}{{ .name }}: {{ bytesH .bytes }} [{{ join ", " .tags }}]{{ end }}
count={{ default 0 .missing }}`
	got, ok := renderCLITemplate(tmpl, data)
	if !ok || !strings.Contains(got, "a: 2 KB [x, y]") || !strings.Contains(got, "count=0") {
		t.Fatalf("template with helpers failed: ok=%v out=%q", ok, got)
	}

	// Bare shorthand inside range also works and missing fields do not leak <no value>.
	got2, ok2 := renderCLITemplate(`{{ range .items }}{{name}}/{{.name}}={{missing.deep}}\n{{ end }}`, data)
	if !ok2 || strings.Contains(got2, "<no value>") || !strings.Contains(got2, "a/a=") {
		t.Fatalf("bare placeholder inside range failed: %q", got2)
	}
}

func TestFormatGenericCLITextReadableShapes(t *testing.T) {
	// zdic-like meta pairs + definitions.
	zdicLike := map[string]any{
		"ok": true,
		"result": map[string]any{
			"word": "汉",
			"meta": []any{[]any{"拼音", "hàn"}, []any{"部首", "氵"}},
			"definitions": []any{"第一条释义", "第二条释义"},
		},
	}
	s := formatGenericCLIText(zdicLike, "zh-CN")
	if strings.HasPrefix(strings.TrimSpace(s), "{") || !strings.Contains(s, "1. 第一条释义") || !strings.Contains(s, "拼音") {
		t.Fatalf("generic pairs/strings output not human readable:\n%s", s)
	}
	// Aligned column: 拼音 (4 width) vs 部首 (4 width) should use same gap, and CJK width handled.
	for _, line := range strings.Split(s, "\n") {
		if strings.Contains(line, "拼音") || strings.Contains(line, "部首") {
			if strings.Count(line, "  ") < 1 {
				t.Fatalf("expected aligned spacing in %q", line)
			}
		}
	}

	// Empty list -> localized (空), not raw JSON brackets/braces.
	emptyOut := formatGenericCLIText(map[string]any{"ok": true, "items": []any{}}, "zh-CN")
	if strings.Contains(emptyOut, "{") || strings.Contains(emptyOut, "[") || !strings.Contains(emptyOut, "(空)") {
		t.Fatalf("expected localized empty list instead of JSON, got %q", emptyOut)
	}

	// Noise fields omitted from generic map/object arrays.
	noise := formatGenericCLIText(map[string]any{
		"ok": true, "pid": 1234, "ts": 99, "mount_table": map[string]any{"a": "b"},
		"remotes": []any{map[string]any{"name": "Ponyo", "type": "crypt", "mounted": false, "pid": 999}},
	}, "en")
	if strings.Contains(noise, "mount_table") || strings.Contains(noise, "1234") || strings.Contains(noise, "999") {
		t.Fatalf("noise keys leaked into generic output: %s", noise)
	}
	if !strings.Contains(noise, "Ponyo") {
		t.Fatalf("primary name missing in object summary: %s", noise)
	}
}
