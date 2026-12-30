package httpjson

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRenderTemplateFormatsAndPaths(t *testing.T) {
	raw := `{
	  "lastPrice": "48221.456",
	  "priceChangePercent": "-1.672",
	  "quoteVolume": 836202093.4,
	  "data": {"f43": 4123.45, "f58": "上证指数"},
	  "current_condition": [{"temp_C": "21", "weatherDesc": [{"value": "Sunny"}]}]
	}`
	var doc any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatal(err)
	}

	out, _, err := renderTemplate("{lastPrice:,.0f} USD ({priceChangePercent:+.2f}%)", doc, doc)
	if err != nil || out != "48,221 USD (-1.67%)" {
		t.Fatalf("unexpected template output: %q err=%v", out, err)
	}

	focus, ok := resolvePath(doc, "current_condition[0]")
	if !ok {
		t.Fatal("resolvePath current_condition[0] failed")
	}
	out2, _, err := renderTemplate("{temp_C}°C · {weatherDesc[0].value}", doc, focus)
	if err != nil || out2 != "21°C · Sunny" {
		t.Fatalf("unexpected weather template: %q err=%v", out2, err)
	}

	out3, gaps, err := renderTemplate("{.data.f43:.1f} {missing.key}", doc, doc)
	if err != nil || !strings.HasPrefix(out3, "4123.4 ") || len(gaps) != 1 {
		t.Fatalf("unexpected dot/missing render: %q gaps=%v err=%v", out3, gaps, err)
	}

	// Literal braces escape and Chinese text survive.
	out4, _, err := renderTemplate("汇率 {{USD}}: {data.f43:,.2f}", doc, doc)
	if err != nil || out4 != "汇率 {USD}: 4,123.45" {
		t.Fatalf("unexpected escaped/brace render: %q err=%v", out4, err)
	}
}
