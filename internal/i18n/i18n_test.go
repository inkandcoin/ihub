package i18n

import (
	"encoding/json"
	"testing"
)

func TestResolveAndLocalizedText(t *testing.T) {
	if got := ResolveLocale("zh_CN", "en"); got != LocaleZhCN {
		t.Fatalf("got %q want %q", got, LocaleZhCN)
	}
	if got := ResolveLocale("auto", "en"); got != LocaleEN {
		t.Fatalf("got %q want %q", got, LocaleEN)
	}

	var lt LocalizedText
	if err := json.Unmarshal([]byte(`{"en":"Music","zh-CN":"音乐"}`), &lt); err != nil {
		t.Fatal(err)
	}
	if got := lt.Resolve(LocaleZhCN, "fallback"); got != "音乐" {
		t.Fatalf("got %q want 音乐", got)
	}
	if got := lt.Resolve(LocaleEN, "fallback"); got != "Music" {
		t.Fatalf("got %q want Music", got)
	}

	var plain LocalizedText
	if err := json.Unmarshal([]byte(`"Plain Title"`), &plain); err != nil {
		t.Fatal(err)
	}
	if got := plain.Resolve(LocaleZhCN, "fallback"); got != "Plain Title" {
		t.Fatalf("got %q want Plain Title", got)
	}

	if got := T(LocaleZhCN, "cli.plugin.removed", "demo"); got != `已卸载插件 "demo"` {
		t.Fatalf("unexpected zh translation: %q", got)
	}
}
