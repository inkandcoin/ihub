package plugin

import "fmt"

// builtinCLISpecs declares terminal + launcher CLI commands for the official built-in plugins.
// Each leaf maps to the plugin's own HTTP route so `ihub rss items <id>` and the launcher run
// the exact same code path and return the exact same JSON body for --json.
func builtinCLISpecs() map[string]*CLISpec {
	specs := map[string]*CLISpec{
		"links": {
			Command: "links",
			Help:    bi("List bookmark groups and links", "列出书签分组与链接"),
			Method:  "GET",
			Path:    "/api/links",
		},
		"services": {
			Command: "services",
			Help:    bi("Service status probes and cards", "家庭服务状态探测与服务卡"),
			Subcommands: []CLISubcommand{
				{
					Name:   "list",
					Help:   bi("List service groups and entries", "列出服务分组与服务项"),
					Method: "GET",
					Path:   "/api/services",
				},
				{
					Name:   "probe",
					Help:   bi("Probe one service card by id", "按卡片 ID 探测一个服务"),
					Method: "GET",
					Path:   "/api/services/{card_id}/probe",
					Params: []CLIParam{
						{
							Name:       "card_id",
							Positional: true,
							Help:       bi("Service card id (from `ihub services list`)", "服务卡片 ID（见 ihub services list）"),
						},
					},
				},
			},
		},
		"rss": {
			Command: "rss",
			Help:    bi("RSS subscriptions and headlines", "RSS 订阅与最新文章"),
			Subcommands: []CLISubcommand{
				{
					Name:   "list",
					Help:   bi("List subscribed feeds and status", "查看订阅源列表与状态"),
					Method: "GET",
					Path:   "/api/rss",
				},
				{
					Name:   "items",
					Help:   bi("List recent items of a feed", "查看某个订阅源的最新文章"),
					Method: "GET",
					Path:   "/api/rss/items",
					Format: "{{ range .items }}{{ .title }}\n  {{ .published_text }} · {{ .href }}\n{{ end }}",
					Params: []CLIParam{
						{
							Name:       "feed_id",
							Positional: true,
							In:         "query",
							Help:       bi("Feed id", "订阅源 ID"),
						},
						{
							Name:  "limit",
							Short: "n",
							Type:  "int",
							In:    "query",
							Help:  bi("Max items to return (1-20)", "最多返回条数（1-20）"),
						},
					},
				},
				{
					Name:   "refresh",
					Help:   bi("Refresh one feed immediately", "立即刷新指定订阅源"),
					Method: "POST",
					Path:   "/api/rss/feeds/{feed_id}/refresh",
					Params: []CLIParam{
						{
							Name:       "feed_id",
							Positional: true,
							Help:       bi("Feed id", "订阅源 ID"),
						},
					},
				},
			},
		},
		"vitals": {
			Command: "vitals",
			Help:    bi("Local CPU, memory and disk snapshot", "本机 CPU、内存与磁盘快照"),
			Method:  "GET",
			Path:    "/api/vitals",
		},
	}
	for id, spec := range specs {
		if err := ValidateCLI(spec); err != nil {
			panic(fmt.Sprintf("builtin cli %s invalid: %v", id, err))
		}
	}
	return specs
}

func applyBuiltinCLIs(entries map[string]builtinEntry) {
	specs := builtinCLISpecs()
	for id, spec := range specs {
		b, ok := entries[id]
		if !ok {
			continue
		}
		mf := b.manifest
		mf.CLI = spec
		b.manifest = mf
		entries[id] = b
	}
}
