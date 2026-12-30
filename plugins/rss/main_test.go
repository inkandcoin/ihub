package rss

import (
	"testing"
)

func TestParseRSSAndAtom(t *testing.T) {
	t.Setenv("IHUB_CONFIG_DIR", t.TempDir())
	rssXML := `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Example &amp; Feed</title><link>https://example.com/</link>
<image><url>https://example.com/icon.png</url></image>
<item><title><![CDATA[Hello <b>World</b>]]></title><link>https://example.com/2</link><pubDate>Wed, 02 Oct 2024 13:00:00 GMT</pubDate></item>
<item><title>First</title><guid>https://example.com/1</guid><pubDate>Wed, 02 Oct 2024 12:00:00 GMT</pubDate></item>
<item><title>NonPerma</title><guid isPermaLink="false">tag:example,123</guid><pubDate>Wed, 02 Oct 2024 11:00:00 GMT</pubDate></item>
</channel></rss>`
	title, site, icon, items, err := parseFeed([]byte(rssXML), "zh-CN")
	if err != nil {
		t.Fatal(err)
	}
	if title != "Example & Feed" || site != "https://example.com/" || icon != "https://example.com/icon.png" {
		t.Fatalf("unexpected channel metadata: %q %q %q", title, site, icon)
	}
	if len(items) != 3 || items[0].Title != "Hello World" || items[0].Href != "https://example.com/2" {
		t.Fatalf("unexpected items order/fields: %+v", items)
	}
	if items[1].Href != "https://example.com/1" || items[2].Href != "" {
		t.Fatalf("guid permalink semantics mismatch (legacy only uses non-false isPermaLink guid): %+v", items)
	}

	atomXML := `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
<title>Atom Feed</title><link href="https://atom.example.com/home" rel="alternate"/>
<entry><title>A1</title><link rel="self" href="https://atom.example.com/self"/><link href="https://atom.example.com/a1" rel="alternate"/><updated>2024-10-02T14:00:00Z</updated></entry>
</feed>`
	_, asite, _, aitems, err := parseFeed([]byte(atomXML), "en")
	if err != nil || asite != "https://atom.example.com/home" {
		t.Fatalf("atom channel link failed: %q %v", asite, err)
	}
	if len(aitems) != 1 || aitems[0].Href != "https://atom.example.com/a1" {
		t.Fatalf("atom link selection failed: %+v", aitems)
	}

	// Config normalization roundtrip.
	if err := writeConfig(rssConfig{Refresh: 600, Feeds: []feedSpec{{ID: "hn", Title: "HN", URL: "https://news.ycombinator.com/rss", Enabled: true, Limit: 5}}}); err != nil {
		t.Fatal(err)
	}
	cfg := loadConfig()
	if cfg.Refresh != 600 || len(cfg.Feeds) != 1 || cfg.Feeds[0].ID != "hn" {
		t.Fatalf("config roundtrip failed: %+v", cfg)
	}
}
