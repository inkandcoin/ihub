package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/inkandcoin/ihub/internal/config"
)

func TestValidateCLIDeclarations(t *testing.T) {
	validLeaf := &CLISpec{
		Command: "foo",
		Method:  "GET",
		Path:    "/api/foo",
		Params: []CLIParam{
			{Name: "word", Positional: true},
			{Name: "limit", Short: "n", Type: "int", Default: 5, HasDefault: true},
			{Name: "verbose", Short: "v", Type: "bool", Default: false, HasDefault: true},
		},
	}
	if err := ValidateCLI(validLeaf); err != nil {
		t.Fatalf("valid spec rejected: %v", err)
	}
	for _, r := range []string{"list", "list-detail", "grid"} {
		if err := ValidateCLI(&CLISpec{Command: "foo", Method: "GET", Path: "/api/x", Render: r}); err != nil {
			t.Fatalf("render %q should be valid: %v", r, err)
		}
	}

	cases := map[string]*CLISpec{
		"host collision":    {Command: "plugin", Method: "GET", Path: "/api/x"},
		"uppercase command": {Command: "Foo", Method: "GET", Path: "/api/x"},
		"empty path":        {Command: "foo", Method: "GET"},
		"double slash path": {Command: "foo", Method: "GET", Path: "//evil/api"},
		"dotdot path":       {Command: "foo", Method: "GET", Path: "/api/../secret"},
		"bad method":        {Command: "foo", Method: "TRACE", Path: "/api/x"},
		"short reserved":    {Command: "foo", Method: "GET", Path: "/api/x", Params: []CLIParam{{Name: "huh", Short: "h"}}},
		"nargs on flag":     {Command: "foo", Method: "GET", Path: "/api/x", Params: []CLIParam{{Name: "x", Nargs: "*"}}},
		"bad render face":   {Command: "foo", Method: "GET", Path: "/api/x", Render: "markdown"},
		"bad render sub":    {Command: "foo", Subcommands: []CLISubcommand{{Name: "a", Method: "GET", Path: "/api/x", Render: "table"}}},
		"bool default true": {Command: "foo", Method: "GET", Path: "/api/x", Params: []CLIParam{{Name: "f", Type: "bool", Default: true, HasDefault: true}}},
		"placeholder unbound": {
			Command: "foo", Method: "GET", Path: "/api/x/{id}", Params: []CLIParam{{Name: "other", Positional: true}},
		},
		"path placeholder query in": {
			Command: "foo", Method: "GET", Path: "/api/x/{id}", Params: []CLIParam{{Name: "id", Positional: true, In: "query"}},
		},
		"face and subs both": {
			Command: "foo", Path: "/api/x", Subcommands: []CLISubcommand{{Name: "a", Method: "GET", Path: "/api/x"}},
		},
		"two implicit": {
			Command: "foo",
			Subcommands: []CLISubcommand{
				{Name: "a", Method: "GET", Path: "/api/x", Implicit: true},
				{Name: "b", Method: "GET", Path: "/api/x", Implicit: true},
			},
		},
		"duplicate short": {
			Command: "foo", Method: "GET", Path: "/api/x", Params: []CLIParam{{Name: "a", Short: "s"}, {Name: "b", Short: "s"}},
		},
	}
	for name, spec := range cases {
		if err := ValidateCLI(spec); err == nil {
			t.Errorf("%s: expected validation error, got nil", name)
		}
	}

	// Unknown param key in JSON must fail loudly (catches positional typo).
	var p CLIParam
	if err := json.Unmarshal([]byte(`{"name":"word","posisional":true}`), &p); err == nil {
		t.Fatal("expected unknown param field error for posisional typo")
	}
}

func TestCLIParseArgsAndRouteBuilding(t *testing.T) {
	params := []CLIParam{
		{Name: "word", Positional: true},
		{Name: "limit", Short: "n", Type: "int"},
		{Name: "verbose", Short: "v", Type: "bool"},
		{Name: "mode", Choices: []any{"fast", "slow"}},
	}

	// Flag order, short flags, =value and positional order all agree.
	out := parseCLILeafArgs(params, "ihub foo", []string{"--limit=3", "汉", "-v", "--mode", "fast"}, "zh-CN")
	if out.errMsg != "" || !out.provide["verbose"] || out.values["word"] != "汉" || out.values["limit"] != 3 || out.values["mode"] != "fast" {
		t.Fatalf("unexpected parse outcome: %+v", out)
	}

	// Negative number positional must not be treated as a flag.
	neg := parseCLILeafArgs([]CLIParam{{Name: "delta", Positional: true, Type: "int"}}, "ihub p", []string{"-5"}, "en")
	if neg.errMsg != "" || neg.values["delta"] != -5 {
		t.Fatalf("negative positional failed: %+v", neg)
	}

	// Error cases return exit-2-style parse outcome.
	for _, argv := range [][]string{
		{},                       // missing required positional
		{"汉", "extra"},           // extra positional
		{"-n", "abc", "汉"},       // bad int
		{"--mode", "turbo", "汉"}, // invalid choice
		{"--nope", "汉"},          // unknown flag
	} {
		res := parseCLILeafArgs(params, "ihub foo", argv, "en")
		if res.errMsg == "" {
			t.Fatalf("expected parse error for %v, got values %+v", argv, res.values)
		}
	}

	// --help wins even when required params are absent.
	helpOut := parseCLILeafArgs(params, "ihub foo", []string{"--help"}, "zh-CN")
	if !helpOut.help || helpOut.errMsg != "" || !strings.Contains(helpOut.usage, "用法") {
		t.Fatalf("help flag failed: %+v", helpOut)
	}

	// Query vs body vs path mapping and native JSON types for POST bodies.
	multiParams := []CLIParam{
		{Name: "words", Positional: true, Nargs: "*", Join: " ", Key: "q"},
		{Name: "traditional", Short: "t", Type: "bool", Default: false, HasDefault: true},
	}
	mo := parseCLILeafArgs(multiParams, "ihub zdic", []string{"hello", "world", "-t"}, "en")
	qPath, query, body, err := buildCLIRoute("GET", "/api/zdic", multiParams, mo)
	if err != nil || qPath != "/api/zdic" || query.Get("q") != "hello world" || query.Get("traditional") != "true" || body != nil {
		t.Fatalf("query mapping failed: path=%s query=%v body=%v err=%v", qPath, query, body, err)
	}

	postParams := []CLIParam{
		{Name: "id", Positional: true},
		{Name: "title", Positional: true},
		{Name: "pin", Short: "p", Type: "bool", Default: false, HasDefault: true},
		{Name: "limit", Type: "int", In: "query"},
	}
	po := parseCLILeafArgs(postParams, "ihub add", []string{"a/b", "标题", "-p", "--limit", "4"}, "zh-CN")
	pPath, pQuery, pBody, err := buildCLIRoute("POST", "/api/items/{id}", postParams, po)
	if err != nil {
		t.Fatalf("buildCLIRoute failed: %v", err)
	}
	if pPath != "/api/items/a%2Fb" || pQuery.Get("limit") != "4" {
		t.Fatalf("path/query mismatch: %q %v", pPath, pQuery)
	}
	if pBody["title"] != "标题" || pBody["pin"] != true {
		t.Fatalf("body mismatch: %#v", pBody)
	}
	if _, leaked := pBody["id"]; leaked {
		t.Fatalf("path param leaked into body: %#v", pBody)
	}
}

// newCLITestManager registers an in-process test plugin exercising all route shapes.
func newCLITestManager(t *testing.T) (*Manager, *string) {
	t.Helper()
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(paths)
	t.Cleanup(mgr.Close)

	lastLocale := new(string)
	handler := func() http.Handler {
		mux := http.NewServeMux()
		mux.HandleFunc("GET /api/demo/search", func(w http.ResponseWriter, r *http.Request) {
			*lastLocale = r.Header.Get("X-IHub-Locale")
			writeJSONTest(w, 200, map[string]any{
				"ok": true, "q": r.URL.Query().Get("q"), "limit": r.URL.Query().Get("limit"),
			})
		})
		mux.HandleFunc("POST /api/demo/items/{kind}", func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			writeJSONTest(w, 200, map[string]any{
				"ok": true, "kind": r.PathValue("kind"), "body": body,
			})
		})
		mux.HandleFunc("POST /api/demo/quick", func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			writeJSONTest(w, 200, map[string]any{"ok": true, "body": body})
		})
		mux.HandleFunc("GET /api/demo/one", func(w http.ResponseWriter, r *http.Request) {
			writeJSONTest(w, 200, map[string]any{"ok": true, "item": map[string]any{"name": "alpha", "count": 3}})
		})
		mux.HandleFunc("GET /api/demo/secret", func(w http.ResponseWriter, r *http.Request) {
			writeJSONTest(w, 200, map[string]any{"ok": true, "secret": 42})
		})
		mux.HandleFunc("GET /api/demo/fail", func(w http.ResponseWriter, r *http.Request) {
			writeJSONTest(w, 400, map[string]any{"ok": false, "error": "boom", "hint": "try again"})
		})
		return mux
	}

	mgr.builtins["demo-cli"] = builtinEntry{
		manifest: Manifest{
			ID:             "demo-cli",
			Version:        "0.1.0",
			Name:           bi("Demo CLI", "演示命令"),
			Description:    bi("Demo plugin CLI", "演示插件命令"),
			Icon:           "terminal",
			Command:        []string{"./demo-cli"},
			DefaultRuntime: "inprocess",
			APIPrefixes:    []string{"/api/demo"},
			CLI: &CLISpec{
				Command: "demo",
				Help:    bi("Demo commands", "演示命令集合"),
				Subcommands: []CLISubcommand{
					{
						Name:   "search",
						Help:   bi("Search words", "搜索词"),
						Method: "GET",
						Path:   "/api/demo/search",
						Render: "list",
						Params: []CLIParam{
							{Name: "words", Positional: true, Nargs: "*", Join: " ", Key: "q"},
							{Name: "limit", Short: "n", Type: "int"},
						},
					},
					{
						Name:   "add",
						Help:   bi("Add an item", "新增条目"),
						Method: "POST",
						Path:   "/api/demo/items/{kind}",
						Params: []CLIParam{
							{Name: "kind", Positional: true},
							{Name: "title", Positional: true},
							{Name: "pin", Short: "p", Type: "bool", Default: false, HasDefault: true},
						},
					},
					{
						Name:     "new",
						Implicit: true,
						Method:   "POST",
						Path:     "/api/demo/quick",
						Format:   "",
						Help:     bi("Quick add", "快速新增"),
						Params:   []CLIParam{{Name: "title", Positional: true, Nargs: "+", Join: " "}},
					},
					{
						Name:   "one",
						Method: "GET",
						Path:   "/api/demo/one",
						Format: "{{item.name}} ({{item.count}})",
					},
					{
						Name:        "secret",
						Interactive: true,
						Method:      "GET",
						Path:        "/api/demo/secret",
					},
					{
						Name:   "fail",
						Method: "GET",
						Path:   "/api/demo/fail",
					},
				},
			},
		},
		newHandler: handler,
		dir:        paths.Root,
	}
	if err := ValidateCLI(mgr.builtins["demo-cli"].manifest.CLI); err != nil {
		t.Fatalf("test CLI spec invalid: %v", err)
	}
	return mgr, lastLocale
}

func writeJSONTest(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func TestManagerRunCLICommandAndCatalog(t *testing.T) {
	mgr, lastLocale := newCLITestManager(t)
	ctx := context.Background()

	// Catalog shape and required flags shared with frontend commandPalette.
	cat := mgr.CLICommandsCatalog("zh-CN", "http://127.0.0.1:8790")
	var demo map[string]any
	for _, c := range cat {
		if c["command"] == "demo" {
			demo = c
			break
		}
	}
	if demo == nil || demo["tool"] != "demo-cli" || demo["help"] != "演示命令集合" || demo["icon"] != "terminal" {
		t.Fatalf("unexpected catalog entry: %+v", demo)
	}
	subs := demo["subcommands"].([]map[string]any)
	if subs[0]["help"] != "搜索词" {
		t.Fatalf("expected localized subcommand help, got %+v", subs[0])
	}
	if subs[0]["render"] != "list" || demo["render"] != "" {
		t.Fatalf("expected per-leaf render hint in catalog, got demo=%+v subs[0]=%+v", demo, subs[0])
	}
	if err := ValidateCLI(&CLISpec{Command: "oklist", Method: "GET", Path: "/api/x", Render: "list"}); err != nil {
		t.Fatalf("render=list leaf should validate: %v", err)
	}
	wordsParam := subs[0]["params"].([]map[string]any)[0]
	if wordsParam["required"] != true {
		t.Fatalf("nargs=* without default must default to required (so launcher space completes instead of running), got %+v", wordsParam)
	}
	// Empty invocation of that required multi-value param fails locally with exit 2 (usage error),
	// rather than calling the plugin with an empty query.
	if rEmpty, eEmpty := mgr.RunCLICommand(ctx, "demo", "search", nil, "en"); eEmpty != nil || rEmpty.Exit != 2 || rEmpty.OK {
		t.Fatalf("empty required nargs=* should exit 2, got res=%+v err=%v", rEmpty, eEmpty)
	}

	// 1. GET query with multi-word join + flag value.
	r1, e1 := mgr.RunCLICommand(ctx, "demo", "search", []string{"汉", "字", "-n", "5"}, "zh-CN")
	if e1 != nil || !r1.OK || r1.Exit != 0 || *lastLocale != "zh-CN" {
		t.Fatalf("search failed: err=%v res=%+v", e1, r1)
	}
	dataMap := r1.Data.(map[string]any)
	if dataMap["q"] != "汉 字" || dataMap["limit"] != "5" {
		t.Fatalf("unexpected plugin query payload: %+v", dataMap)
	}
	// JSON round-trip of Data == parsed Text in JSON mode (`--json` equals HTTP body).
	rj, _ := mgr.RunCLICommand(ctx, "demo", "search", []string{"汉", "--json"}, "zh-CN")
	var textParsed any
	if json.Unmarshal([]byte(rj.Text), &textParsed) != nil || !reflect.DeepEqual(textParsed, rj.Data) {
		t.Fatalf("--json text and data drifted: %s vs %+v", rj.Text, rj.Data)
	}

	// 2. Implicit subcommand (`demo 今天 挺好` -> `demo new 今天 挺好`).
	ri, ei := mgr.RunCLICommand(ctx, "demo", "", []string{"今天", "挺好"}, "zh-CN")
	if ei != nil || !ri.OK || ri.Sub != "new" {
		t.Fatalf("implicit subcommand failed: err=%v res=%+v", ei, ri)
	}
	if ri.Data.(map[string]any)["body"].(map[string]any)["title"] != "今天 挺好" {
		t.Fatalf("implicit sub payload wrong: %+v", ri.Data)
	}

	// 3. Path param + body + short bool flag.
	ra, ea := mgr.RunCLICommand(ctx, "demo", "add", []string{"news", "hello", "-p"}, "en")
	if ea != nil || !ra.OK || ra.Data.(map[string]any)["kind"] != "news" {
		t.Fatalf("add path param failed: %v %+v", ea, ra)
	}
	bm := ra.Data.(map[string]any)["body"].(map[string]any)
	if bm["title"] != "hello" || bm["pin"] != true {
		t.Fatalf("add body wrong: %+v", bm)
	}

	// 4. Format template.
	rf, _ := mgr.RunCLICommand(ctx, "demo", "one", nil, "en")
	if rf.Text != "alpha (3)" {
		t.Fatalf("format template output = %q, want alpha (3)", rf.Text)
	}

	// 5. Bad argv is inside result (exit 2), not transport error.
	rb, eb := mgr.RunCLICommand(ctx, "demo", "add", []string{}, "zh-CN")
	if eb != nil || rb.OK || rb.Exit != 2 || rb.Error == "" || !strings.Contains(rb.Stderr, "用法") {
		t.Fatalf("bad args contract broken: err=%v res=%+v", eb, rb)
	}

	// 6. Plugin HTTP error lifts error and hint to top level, never fake success.
	rf2, ef2 := mgr.RunCLICommand(ctx, "demo", "fail", nil, "en")
	if ef2 != nil || rf2.OK || rf2.Exit != 1 || rf2.Error != "boom" || rf2.Hint != "try again" {
		t.Fatalf("plugin error lifting failed: err=%v res=%+v", ef2, rf2)
	}

	// 7. Request-level rejections: unknown command, interactive refusal, oversized argv.
	if _, ce := mgr.RunCLICommand(ctx, "no-such", "", nil, "en"); ce == nil {
		t.Fatal("unknown command must return CLIError")
	}
	if _, ce := mgr.RunCLICommand(ctx, "demo", "secret", nil, "zh-CN"); ce == nil || !strings.Contains(ce.Message, "交互") {
		t.Fatalf("interactive leaf must be refused via API with zh hint, got %+v", ce)
	}
	// ...but allowed in terminal mode.
	if rt, ce := mgr.RunCLITerminal(ctx, "demo", "secret", nil, "en"); ce != nil || !rt.OK {
		t.Fatalf("terminal interactive run failed: %+v %v", rt, ce)
	}
	bigArgv := make([]string, CLIMaxArgvTokens+1)
	if _, ce := mgr.RunCLICommand(ctx, "demo", "one", bigArgv, "en"); ce == nil {
		t.Fatal("oversized argv must return CLIError")
	}

	// 7b. Face-level --help on a command with subcommands returns subcommand overview (exit 0).
	sub, _, helpOut, hpErr := mgr.PreviewCLITerminal("demo", []string{"--help"}, "zh-CN")
	if hpErr != nil || sub != "" || !strings.Contains(helpOut, "搜索词") || !strings.Contains(helpOut, "ihub demo") {
		t.Fatalf("face-level --help preview failed: sub=%q help=%q err=%v", sub, helpOut, hpErr)
	}
	rh, rhErr := mgr.RunCLICommand(ctx, "demo", "", []string{"--help"}, "zh-CN")
	if rhErr != nil || !rh.OK || rh.Exit != 0 || !strings.Contains(rh.Text, "search") {
		t.Fatalf("face-level --help run failed: %+v %v", rh, rhErr)
	}

	// 8. Case-insensitive command lookup still reports canonical command name.
	rc, ec := mgr.RunCLICommand(ctx, "DEMO", "one", nil, "en")
	if ec != nil || rc.Command != "demo" || rc.Sub != "one" {
		t.Fatalf("case-insensitive lookup failed: %+v %v", rc, ec)
	}

	// 9. PreviewCLITerminal handles sub token in args and --help locally.
	sub, rest, helpText, perr := mgr.PreviewCLITerminal("demo", []string{"one", "--help"}, "en")
	if perr != nil || sub != "one" || len(rest) != 1 || !strings.Contains(helpText, "ihub demo one") {
		t.Fatalf("PreviewCLITerminal help failed: %q %v %q %v", sub, rest, helpText, perr)
	}
	// Unknown subcommand falls back to the implicit leaf when one is declared...
	_, fallbackRest, _, perr2 := mgr.PreviewCLITerminal("demo", []string{"--json", "list"}, "en")
	if perr2 != nil || len(fallbackRest) != 2 {
		t.Fatalf("expected implicit fallback for unknown token, got %v %v", fallbackRest, perr2)
	}
	// ...and errors cleanly when no implicit subcommand is declared.
	noImplicit := &CLISpec{Command: "fixed", Subcommands: []CLISubcommand{
		{Name: "list", Method: "GET", Path: "/api/x"},
	}}
	if _, _, _, ce := resolveCLISubcommand(noImplicit, "", []string{"--json", "bogus"}, "zh-CN"); ce == nil {
		t.Fatal("expected unknown subcommand error when no implicit subcommand exists")
	}
	// --json before a valid subcommand is preserved in rest and forwarded to the leaf.
	sub3, rest3, _, perr3 := mgr.PreviewCLITerminal("demo", []string{"--json", "one"}, "en")
	if perr3 != nil || sub3 != "one" || len(rest3) != 1 || rest3[0] != "--json" {
		t.Fatalf("leading --json before subcommand failed: %q %v %v", sub3, rest3, perr3)
	}
}

func TestRunCLICommandExternalSubprocess(t *testing.T) {
	paths := config.ResolvePathsFrom(t.TempDir())
	t.Setenv("IHUB_CONFIG_DIR", paths.Root)
	if err := paths.EnsureLayout(); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(paths)
	mgr.SetSocketNamespace("test-" + strings.ReplaceAll(t.Name(), "/", "-"))
	defer mgr.Close()

	srcDir := buildGoHelloWorldExample(t)
	if _, _, err := mgr.Link(srcDir, false); err != nil {
		t.Fatalf("Link failed: %v", err)
	}
	if got := mgr.RunningCount(); got != 0 {
		t.Fatalf("expected 0 resident plugins before command, got %d", got)
	}

	res, cliErr := mgr.RunCLICommand(context.Background(), "hello", "", []string{"Alice"}, "en")
	if cliErr != nil || !res.OK || res.Text != "Hello, Alice!" {
		t.Fatalf("external subprocess hello failed: err=%v res=%+v", cliErr, res)
	}
	if got := mgr.RunningCount(); got != 1 {
		t.Fatalf("plugin should be woken on demand and stay resident, got %d", got)
	}

	zhRes, zhErr := mgr.RunCLICommand(context.Background(), "hello", "", []string{"小明"}, "zh-CN")
	if zhErr != nil || zhRes.Text != "你好，小明！" {
		t.Fatalf("zh locale not propagated to plugin: res=%+v err=%v", zhRes, zhErr)
	}
}
