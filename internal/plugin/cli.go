package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/inkandcoin/ihub/internal/config"
	"github.com/inkandcoin/ihub/internal/i18n"
)

// HostCommandNames are top-level subcommands owned by the Go binary itself.
// A plugin may not shadow any of them (especially `plugin`, which re-enables plugins).
var HostCommandNames = map[string]bool{
	"__plugin-serve": true,
	"help":           true,
	"version":        true,
	"serve":          true,
	"health":         true,
	"wall":           true,
	"capsule":        true,
	"capsules":       true,
	"commands":       true,
	"clipboard":      true,
	"cb":             true,
	"plugin":         true,
	"auth":           true,
}

const (
	// CLIMaxArgvTokens and CLIMaxArgvChars bound accepted argument vectors.
	CLIMaxArgvTokens = 64
	CLIMaxArgvChars  = 8_000

	maxCLITextOutput = 256 * 1024 // text/stderr cap per command result
	maxCLIBodyRead   = 8 << 20    // 8 MiB HTTP body read cap before truncation

	defaultCLITimeoutSeconds = 30
	maxCLITimeoutSeconds     = 600
)

var (
	cliCommandPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	cliParamPattern   = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
	pathParamPattern  = regexp.MustCompile(`\{([a-zA-Z_][a-zA-Z0-9_]*)\}`)
	formatPlaceholder = regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`)
)

// CLIParam declares one argument (positional or flag) of a plugin CLI leaf.
// Semantics mirror legacy faces.cli (argparse) and map onto the plugin's own HTTP route.
type CLIParam struct {
	Name       string             `json:"name"`
	Type       string             `json:"type,omitempty"` // str (default) | int | float | bool
	Positional bool               `json:"positional,omitempty"`
	Nargs      string             `json:"nargs,omitempty"` // "" | "?" | "*" | "+"
	Choices    []any              `json:"choices,omitempty"`
	Short      string             `json:"short,omitempty"`
	Default    any                `json:"default,omitempty"`
	HasDefault bool               `json:"-"`
	Help       i18n.LocalizedText `json:"help,omitempty"`
	Required   *bool              `json:"required,omitempty"`
	In         string             `json:"in,omitempty"`   // query | body | path (empty = auto)
	Key        string             `json:"key,omitempty"`  // query/body key override (defaults to Name)
	Join       string             `json:"join,omitempty"` // separator to join multi-value params into a string
	HasJoin    bool               `json:"-"`
}

// UnmarshalJSON tracks whether `default` was explicitly present (default: false is meaningful).
func (p *CLIParam) UnmarshalJSON(data []byte) error {
	type rawParam struct {
		Name       string             `json:"name"`
		Type       string             `json:"type"`
		Positional bool               `json:"positional"`
		Nargs      string             `json:"nargs"`
		Choices    []any              `json:"choices"`
		Short      string             `json:"short"`
		Default    any                `json:"default"`
		Help       i18n.LocalizedText `json:"help"`
		Required   *bool              `json:"required"`
		In         string             `json:"in"`
		Key        string             `json:"key"`
		Join       string             `json:"join"`
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	allowed := map[string]bool{
		"name": true, "type": true, "positional": true, "nargs": true, "choices": true,
		"short": true, "default": true, "help": true, "required": true, "in": true,
		"key": true, "join": true,
	}
	for k := range raw {
		if !allowed[k] {
			return fmt.Errorf("unknown CLI param field %q", k)
		}
	}
	var r rawParam
	if err := json.Unmarshal(data, &r); err != nil {
		return err
	}
	*p = CLIParam{
		Name: r.Name, Type: r.Type, Positional: r.Positional, Nargs: r.Nargs,
		Choices: r.Choices, Short: r.Short, Default: r.Default, Help: r.Help,
		Required: r.Required, In: r.In, Key: r.Key, Join: r.Join,
	}
	if v, ok := raw["default"]; ok && string(bytes.TrimSpace(v)) != "null" {
		p.HasDefault = true
	}
	if v, ok := raw["join"]; ok && string(bytes.TrimSpace(v)) != "null" {
		p.HasJoin = true
	}
	return nil
}

func (p CLIParam) paramType() string {
	if p.Type == "" {
		return "str"
	}
	return p.Type
}

func (p CLIParam) targetKey() string {
	if p.Key != "" {
		return p.Key
	}
	return p.Name
}

func (p CLIParam) flagLabel() string {
	return "--" + strings.ReplaceAll(p.Name, "_", "-")
}

// resolvedRequired mirrors the public `required` field sent to the launcher catalog.
func (p CLIParam) resolvedRequired() bool {
	if p.Required != nil {
		return *p.Required
	}
	if !p.Positional || p.Nargs == "?" {
		return false
	}
	// Legacy + commandPalette.ts rule: a positional without an explicit default is required
	// (including nargs="*" — set default: [] or required: false to opt into an optional multi-value).
	return !p.HasDefault
}

// CLISubcommand is one sub-leaf of a multi-subcommand plugin CLI declaration.
type CLISubcommand struct {
	Name           string             `json:"name"`
	Help           i18n.LocalizedText `json:"help,omitempty"`
	Interactive    bool               `json:"interactive,omitempty"`
	Implicit       bool               `json:"implicit,omitempty"`
	Method         string             `json:"method,omitempty"`
	Path           string             `json:"path,omitempty"`
	Format         string             `json:"format,omitempty"`
	TextField      string             `json:"text_field,omitempty"`
	Render         string             `json:"render,omitempty"`
	TimeoutSeconds int                `json:"timeout_seconds,omitempty"`
	Params         []CLIParam         `json:"params,omitempty"`
}

// CLISpec is the `cli` declaration in manifest.json (or a builtin's Manifest).
// Either declare leaf fields (method/path/params) directly, or `subcommands`.
type CLISpec struct {
	Command        string             `json:"command"`
	Help           i18n.LocalizedText `json:"help,omitempty"`
	Interactive    bool               `json:"interactive,omitempty"`
	Method         string             `json:"method,omitempty"`
	Path           string             `json:"path,omitempty"`
	Format         string             `json:"format,omitempty"`
	TextField      string             `json:"text_field,omitempty"`
	Render         string             `json:"render,omitempty"`
	TimeoutSeconds int                `json:"timeout_seconds,omitempty"`
	Params         []CLIParam         `json:"params,omitempty"`
	Subcommands    []CLISubcommand    `json:"subcommands,omitempty"`
}

// CLIRunResult is the launcher/CLI outcome contract (matches web CommandRunResult).
type CLIRunResult struct {
	OK         bool     `json:"ok"`
	Exit       int      `json:"exit"`
	Command    string   `json:"command"`
	Sub        string   `json:"sub"`
	Argv       []string `json:"argv"`
	Text       string   `json:"text"`
	Stderr     string   `json:"stderr"`
	Data       any      `json:"data"`
	Error      string   `json:"error"`
	Hint       string   `json:"hint"`
	Truncated  bool     `json:"truncated"`
	DurationMS int64    `json:"duration_ms"`
}

// CLIError is a request-level rejection (HTTP 400): unknown command/subcommand,
// interactive-only command, or oversized argv. Argument parse failures are NOT CLIError;
// they are reported inside CLIRunResult with Exit=2 just like argparse.
type CLIError struct {
	Message string `json:"error"`
	Hint    string `json:"hint,omitempty"`
}

func (e *CLIError) Error() string { return e.Message }

// ValidateCLI validates a manifest's `cli` declaration at load time (fail loudly on typos).
func ValidateCLI(c *CLISpec) error {
	if c == nil {
		return nil
	}
	if !cliCommandPattern.MatchString(c.Command) {
		return fmt.Errorf("cli.command %q must match [a-z0-9][a-z0-9_-]{0,63}", c.Command)
	}
	if HostCommandNames[c.Command] {
		return fmt.Errorf("cli.command %q conflicts with a built-in ihub command", c.Command)
	}
	if err := validateCLITextField(c.TextField, c.Command); err != nil {
		return err
	}
	if err := validateCLIRender(c.Render, c.Command); err != nil {
		return err
	}
	if len(c.Subcommands) > 0 {
		if c.Path != "" || len(c.Params) > 0 {
			return fmt.Errorf("cli %q: declare either subcommands or top-level path/params, not both", c.Command)
		}
		seen := map[string]bool{}
		implicitCount := 0
		for i := range c.Subcommands {
			sub := &c.Subcommands[i]
			if !cliCommandPattern.MatchString(sub.Name) {
				return fmt.Errorf("cli %q: invalid subcommand name %q", c.Command, sub.Name)
			}
			if seen[sub.Name] {
				return fmt.Errorf("cli %q: duplicate subcommand %q", c.Command, sub.Name)
			}
			seen[sub.Name] = true
			if sub.Implicit {
				implicitCount++
			}
			if err := validateCLITextField(sub.TextField, c.Command+"."+sub.Name); err != nil {
				return err
			}
			if err := validateCLIRender(sub.Render, c.Command+"."+sub.Name); err != nil {
				return err
			}
			if err := validateCLILeaf(sub.Method, sub.Path, sub.TimeoutSeconds, sub.Params, c.Command+"."+sub.Name); err != nil {
				return err
			}
		}
		if implicitCount > 1 {
			return fmt.Errorf("cli %q: at most one subcommand may be implicit", c.Command)
		}
		return nil
	}
	return validateCLILeaf(c.Method, c.Path, c.TimeoutSeconds, c.Params, c.Command)
}

func validateCLITextField(tf, where string) error {
	if tf == "" || tf == "-" {
		return nil
	}
	for _, seg := range strings.Split(tf, ".") {
		if !cliParamPattern.MatchString(seg) {
			return fmt.Errorf("cli %s: invalid text_field %q (use dotted field names or '-' to disable)", where, tf)
		}
	}
	return nil
}

// validateCLIRender checks the optional launcher result view hint. Terminal output
// always stays text (or --json); render only changes how the launcher draws result.data.
func validateCLIRender(render, where string) error {
	switch render {
	case "", "list", "list-detail", "grid":
		return nil
	default:
		return fmt.Errorf("cli %s: unsupported render %q (want list, list-detail, or grid)", where, render)
	}
}

func validateCLILeaf(method, path string, timeout int, params []CLIParam, where string) error {
	m := strings.ToUpper(strings.TrimSpace(method))
	if m == "" {
		m = http.MethodGet
	}
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch, http.MethodOptions:
	default:
		return fmt.Errorf("cli %s: unsupported method %q", where, method)
	}
	if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		return fmt.Errorf("cli %s: path %q must start with a single '/'", where, path)
	}
	if strings.Contains(path, "..") {
		return fmt.Errorf("cli %s: path %q must not contain '..'", where, path)
	}
	if _, err := url.ParseRequestURI(path); err != nil {
		return fmt.Errorf("cli %s: invalid path %q: %v", where, path, err)
	}
	if timeout < 0 || timeout > maxCLITimeoutSeconds {
		return fmt.Errorf("cli %s: timeout_seconds must be between 0 and %d", where, maxCLITimeoutSeconds)
	}

	placeholders := map[string]bool{}
	for _, match := range pathParamPattern.FindAllStringSubmatch(path, -1) {
		placeholders[match[1]] = true
	}

	seenNames := map[string]bool{}
	seenShorts := map[string]bool{}
	for i := range params {
		p := &params[i]
		if !cliParamPattern.MatchString(p.Name) {
			return fmt.Errorf("cli %s: invalid param name %q", where, p.Name)
		}
		if seenNames[p.Name] {
			return fmt.Errorf("cli %s: duplicate param %q", where, p.Name)
		}
		seenNames[p.Name] = true
		if p.flagLabel() == "--help" || p.flagLabel() == "--json" {
			return fmt.Errorf("cli %s: param %q uses a reserved flag name", where, p.Name)
		}
		switch p.paramType() {
		case "str", "int", "float", "bool":
		default:
			return fmt.Errorf("cli %s: param %q has unsupported type %q", where, p.Name, p.Type)
		}
		switch p.Nargs {
		case "", "?", "*", "+":
		default:
			return fmt.Errorf("cli %s: param %q has invalid nargs %q", where, p.Name, p.Nargs)
		}
		if !p.Positional && (p.Nargs != "" || p.HasJoin || p.Join != "") {
			return fmt.Errorf("cli %s: param %q: nargs/join require positional: true", where, p.Name)
		}
		if p.Positional && p.Short != "" {
			return fmt.Errorf("cli %s: positional param %q cannot have short", where, p.Name)
		}
		if p.Short != "" {
			if len(p.Short) != 1 || !((p.Short[0] >= 'a' && p.Short[0] <= 'z') || (p.Short[0] >= 'A' && p.Short[0] <= 'Z')) {
				return fmt.Errorf("cli %s: short flag %q must be one ASCII letter", where, p.Short)
			}
			if p.Short == "h" || p.Short == "j" {
				return fmt.Errorf("cli %s: short flag %q is reserved", where, p.Short)
			}
			if seenShorts[p.Short] {
				return fmt.Errorf("cli %s: duplicate short flag -%s", where, p.Short)
			}
			seenShorts[p.Short] = true
		}
		switch p.In {
		case "", "query", "body", "path":
		default:
			return fmt.Errorf("cli %s: param %q has invalid in %q (want query, body or path)", where, p.Name, p.In)
		}
		if placeholders[p.Name] {
			if p.In != "" && p.In != "path" {
				return fmt.Errorf("cli %s: path placeholder {%s} cannot have in=%q", where, p.Name, p.In)
			}
			if p.Nargs != "" {
				return fmt.Errorf("cli %s: path param %q cannot use nargs", where, p.Name)
			}
		}
		if p.paramType() == "bool" && !p.Positional {
			// Pure switch flag: presence sets true, absence is false (matches launcher flag parser).
			if p.HasDefault {
				if b, ok := p.Default.(bool); !ok || b {
					return fmt.Errorf("cli %s: switch param %q must have default: false (or omit default)", where, p.Name)
				}
			}
		}
		if p.HasDefault {
			norm, err := normalizeCLIDefault(p.Default, p.paramType(), p.Nargs)
			if err != nil {
				return fmt.Errorf("cli %s: param %q default: %v", where, p.Name, err)
			}
			p.Default = norm
		}
	}
	// Every path placeholder must be bound to a declared parameter of the same name.
	for ph := range placeholders {
		if !seenNames[ph] {
			return fmt.Errorf("cli %s: path placeholder {%s} has no matching param named %q", where, ph, ph)
		}
	}
	return nil
}

func normalizeCLIDefault(v any, typ, nargs string) (any, error) {
	if (nargs == "*" || nargs == "+") && v != nil {
		arr, ok := v.([]any)
		if !ok {
			return nil, fmt.Errorf("expected array default for nargs=%s", nargs)
		}
		out := make([]any, len(arr))
		for i, item := range arr {
			cv, err := convertScalarAny(item, typ)
			if err != nil {
				return nil, err
			}
			out[i] = cv
		}
		return out, nil
	}
	return convertScalarAny(v, typ)
}

func convertScalarAny(v any, typ string) (any, error) {
	if v == nil {
		return nil, nil
	}
	switch typ {
	case "str":
		s, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("expected string, got %T", v)
		}
		return s, nil
	case "int":
		switch n := v.(type) {
		case int:
			return n, nil
		case float64:
			if n != float64(int64(n)) {
				return nil, fmt.Errorf("expected integer default, got %v", n)
			}
			return int(n), nil
		default:
			return nil, fmt.Errorf("expected int, got %T", v)
		}
	case "float":
		switch n := v.(type) {
		case float64:
			return n, nil
		case int:
			return float64(n), nil
		default:
			return nil, fmt.Errorf("expected number, got %T", v)
		}
	case "bool":
		b, ok := v.(bool)
		if !ok {
			return nil, fmt.Errorf("expected bool, got %T", v)
		}
		return b, nil
	}
	return v, nil
}

func methodOrDefault(method string) string {
	m := strings.ToUpper(strings.TrimSpace(method))
	if m == "" {
		return http.MethodGet
	}
	return m
}

type cliLeafRoute struct {
	method         string
	path           string
	format         string
	textField      string
	params         []CLIParam
	timeoutSeconds int
}

func leafParamsAndRoute(spec *CLISpec, sub CLISubcommand, hasSubs bool) cliLeafRoute {
	if hasSubs {
		return cliLeafRoute{methodOrDefault(sub.Method), sub.Path, sub.Format, sub.TextField, sub.Params, sub.TimeoutSeconds}
	}
	return cliLeafRoute{methodOrDefault(spec.Method), spec.Path, spec.Format, spec.TextField, spec.Params, spec.TimeoutSeconds}
}

// cliFaceEntry is one resolved plugin CLI command before HTTP execution.
type cliFaceEntry struct {
	spec      CLISpec
	pluginID  string
	icon      string
	toolName  i18n.LocalizedText
	panel     string
	helpPlain string
}

func (m *Manager) loadConfigFile() config.Config {
	cfg, _, _ := config.LoadFrom(m.paths.ConfigFile)
	return cfg
}

func (m *Manager) discoverCLIEntries(locale, hostBaseURL string) []cliFaceEntry {
	cfg := m.loadConfigFile()
	disabled := disabledSet(cfg.Plugins.Disabled)
	discovered := m.discover()
	out := make([]cliFaceEntry, 0, len(discovered))
	seenCmd := map[string]string{} // command -> owning plugin id

	for _, d := range discovered {
		mf := d.manifest
		if mf.CLI == nil || disabled[mf.ID] {
			continue
		}
		// Same backend presence rule as List().HasBackend: a command binary or a builtin handler.
		if len(mf.Command) == 0 && !hasBuiltin(m.builtins, mf.ID) {
			continue
		}
		cmd := mf.CLI.Command
		if HostCommandNames[cmd] {
			continue
		}
		if owner, dup := seenCmd[cmd]; dup {
			// Deterministic (discover() is sorted by plugin ID): first plugin owns the name.
			log.Printf("[plugin] duplicate cli command %q from plugin %s ignored (owned by %s)", cmd, mf.ID, owner)
			continue
		}
		seenCmd[cmd] = mf.ID

		panelURL := ""
		if mf.Panel != "" {
			if panelDir, err := resolveSafeSubpath(d.dir, mf.Panel); err == nil {
				if st, err := os.Stat(panelDir); err == nil && st.IsDir() {
					panelURL = formatPanelURL(mf.ID, cfg.Plugins.PanelIsolation, hostBaseURL)
				}
			}
		}
		icon := mf.Icon
		if icon == "" {
			icon = "plug"
		}
		out = append(out, cliFaceEntry{
			spec:      *mf.CLI,
			pluginID:  mf.ID,
			icon:      icon,
			toolName:  mf.Name,
			panel:     panelURL,
			helpPlain: mf.Description.Resolve(locale, ""),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].spec.Command < out[j].spec.Command })
	return out
}

func publicCLIParams(params []CLIParam, locale string) []map[string]any {
	out := make([]map[string]any, 0, len(params))
	for _, p := range params {
		item := map[string]any{
			"name":     p.Name,
			"type":     p.paramType(),
			"required": p.resolvedRequired(),
		}
		if p.Positional {
			item["positional"] = true
		}
		if p.Nargs != "" {
			item["nargs"] = p.Nargs
		}
		if len(p.Choices) > 0 {
			item["choices"] = p.Choices
		}
		if p.Short != "" {
			item["short"] = p.Short
		}
		if p.HasDefault {
			item["default"] = p.Default
		}
		if h := p.Help.Resolve(locale, ""); h != "" {
			item["help"] = h
		}
		out = append(out, item)
	}
	return out
}

// CLICommandsCatalog builds the GET /api/commands catalog (frontend LauncherCommand shape).
func (m *Manager) CLICommandsCatalog(locale, hostBaseURL string) []map[string]any {
	entries := m.discoverCLIEntries(locale, hostBaseURL)
	out := make([]map[string]any, 0, len(entries))
	for _, e := range entries {
		subs := make([]map[string]any, 0, len(e.spec.Subcommands))
		for _, sub := range e.spec.Subcommands {
			subs = append(subs, map[string]any{
				"name":        sub.Name,
				"help":        sub.Help.Resolve(locale, ""),
				"interactive": sub.Interactive,
				"implicit":    sub.Implicit,
				"render":      sub.Render,
				"params":      publicCLIParams(sub.Params, locale),
			})
		}
		out = append(out, map[string]any{
			"command":     e.spec.Command,
			"tool":        e.pluginID,
			"icon":        e.icon,
			"name":        e.toolName.Resolve(locale, e.pluginID),
			"help":        e.spec.Help.Resolve(locale, e.helpPlain),
			"ready":       true,
			"status":      "ok",
			"panel":       e.panel,
			"render":      e.spec.Render,
			"interactive": e.spec.Interactive,
			"params":      publicCLIParams(e.spec.Params, locale),
			"subcommands": subs,
		})
	}
	return out
}

// CLINames returns sorted declared plugin command names (for CLI usage hints).
func (m *Manager) CLINames(locale string) []string {
	entries := m.discoverCLIEntries(locale, "")
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.spec.Command)
	}
	return names
}

// CLICommandsSchema emits a machine-readable JSON Schema catalog of all enabled plugin
// CLI commands and subcommands so external scripts and AI agents can discover and invoke
// `ihub <cmd> ... --json` without embedding an MCP server in the host core.
func (m *Manager) CLICommandsSchema(locale string) []map[string]any {
	entries := m.discoverCLIEntries(locale, "")
	out := make([]map[string]any, 0, len(entries))

	buildInputSchema := func(params []CLIParam) map[string]any {
		props := make(map[string]any, len(params))
		required := make([]string, 0)
		for _, p := range params {
			jsonType := "string"
			switch p.paramType() {
			case "int":
				jsonType = "integer"
			case "float":
				jsonType = "number"
			case "bool":
				jsonType = "boolean"
			}
			var prop map[string]any
			if (p.Nargs == "*" || p.Nargs == "+") && !p.HasJoin {
				prop = map[string]any{
					"type":  "array",
					"items": map[string]any{"type": jsonType},
				}
			} else {
				prop = map[string]any{"type": jsonType}
			}
			if h := p.Help.Resolve(locale, ""); h != "" {
				prop["description"] = h
			}
			if len(p.Choices) > 0 {
				prop["enum"] = p.Choices
			}
			if p.HasDefault {
				prop["default"] = p.Default
			}
			prop["x-positional"] = p.Positional
			if !p.Positional {
				prop["x-flag"] = p.flagLabel()
				if p.Short != "" {
					prop["x-short"] = "-" + p.Short
				}
			}
			props[p.Name] = prop
			if p.resolvedRequired() {
				required = append(required, p.Name)
			}
		}
		schema := map[string]any{
			"type":       "object",
			"properties": props,
		}
		if len(required) > 0 {
			schema["required"] = required
		}
		return schema
	}

	for _, e := range entries {
		if len(e.spec.Subcommands) > 0 {
			for _, sub := range e.spec.Subcommands {
				render := sub.Render
				if render == "" {
					render = e.spec.Render
				}
				desc := sub.Help.Resolve(locale, "")
				if desc == "" {
					desc = e.spec.Help.Resolve(locale, e.helpPlain)
				}
				out = append(out, map[string]any{
					"name":         e.spec.Command + "." + sub.Name,
					"command":      e.spec.Command,
					"subcommand":   sub.Name,
					"plugin":       e.pluginID,
					"description":  desc,
					"invocation":   fmt.Sprintf("ihub %s %s --json", e.spec.Command, sub.Name),
					"interactive":  sub.Interactive,
					"implicit":     sub.Implicit,
					"render":       render,
					"input_schema": buildInputSchema(sub.Params),
				})
			}
			continue
		}
		out = append(out, map[string]any{
			"name":         e.spec.Command,
			"command":      e.spec.Command,
			"plugin":       e.pluginID,
			"description":  e.spec.Help.Resolve(locale, e.helpPlain),
			"invocation":   fmt.Sprintf("ihub %s --json", e.spec.Command),
			"interactive":  e.spec.Interactive,
			"render":       e.spec.Render,
			"input_schema": buildInputSchema(e.spec.Params),
		})
	}
	return out
}

func (m *Manager) findCLIEntry(command, locale string) (*cliFaceEntry, bool) {
	entries := m.discoverCLIEntries(locale, "")
	for i := range entries {
		if entries[i].spec.Command == command {
			return &entries[i], true
		}
	}
	// Case-insensitive fallback for typed commands (`Zdic ...`), unique only.
	var found *cliFaceEntry
	for i := range entries {
		if strings.EqualFold(entries[i].spec.Command, command) {
			if found != nil {
				return nil, false
			}
			found = &entries[i]
		}
	}
	return found, found != nil
}

func subNamesHint(subs []CLISubcommand) string {
	names := make([]string, 0, len(subs))
	for _, s := range subs {
		names = append(names, s.Name)
	}
	return strings.Join(names, ", ")
}

func matchSubName(subs []CLISubcommand, token string) *CLISubcommand {
	for i := range subs {
		if subs[i].Name == token {
			return &subs[i]
		}
	}
	for i := range subs {
		if strings.EqualFold(subs[i].Name, token) {
			return &subs[i]
		}
	}
	var prefixMatch *CLISubcommand
	count := 0
	lower := strings.ToLower(token)
	for i := range subs {
		if token != "" && strings.HasPrefix(strings.ToLower(subs[i].Name), lower) {
			prefixMatch = &subs[i]
			count++
		}
	}
	if count == 1 {
		return prefixMatch
	}
	return nil
}

// resolveCLISubcommand resolves the leaf to run from explicit `sub` (HTTP API) or
// from leading tokens of `argv` (terminal `ihub <cmd> ...` / callers omitting `sub`).
func argvHasHelpFlag(argv []string) bool {
	for _, tok := range argv {
		if tok == "--" {
			return false
		}
		if tok == "-h" || tok == "--help" {
			return true
		}
	}
	return false
}

// buildCLIFaceUsage renders top-level help for a command with subcommands (`ihub rclone --help`).
func buildCLIFaceUsage(spec *CLISpec, locale string) string {
	var b strings.Builder
	b.WriteString(i18n.T(locale, "commands.usage.title") + " ihub " + spec.Command + " [options] <subcommand>\n\n")
	b.WriteString(i18n.T(locale, "commands.subcommands") + "\n")
	for _, sub := range spec.Subcommands {
		col := "  " + sub.Name
		if h := sub.Help.Resolve(locale, ""); h != "" {
			pad := 18 - utf8.RuneCountInString(sub.Name)
			if pad < 1 {
				pad = 1
			}
			col += strings.Repeat(" ", pad) + h
		}
		b.WriteString(col + "\n")
	}
	b.WriteString("\n" + i18n.T(locale, "commands.usage.opts") + "\n")
	b.WriteString("  -h, --help            " + i18n.T(locale, "commands.usage.help_help") + "\n")
	b.WriteString("  -j, --json            " + i18n.T(locale, "commands.usage.json_help") + "\n")
	return b.String()
}

func resolveCLISubcommand(spec *CLISpec, sub string, argv []string, locale string) (string, CLISubcommand, []string, *CLIError) {
	subs := spec.Subcommands
	if len(subs) == 0 {
		leaf := CLISubcommand{
			Method: spec.Method, Path: spec.Path, Format: spec.Format, TextField: spec.TextField,
			TimeoutSeconds: spec.TimeoutSeconds, Params: spec.Params, Interactive: spec.Interactive,
		}
		if sub != "" {
			return "", leaf, nil, &CLIError{Message: i18n.T(locale, "commands.err.sub_not_allowed", spec.Command, sub)}
		}
		return "", leaf, argv, nil
	}

	if sub != "" {
		s := matchSubName(subs, sub)
		if s == nil {
			return "", CLISubcommand{}, nil, &CLIError{
				Message: i18n.T(locale, "commands.err.sub_unknown", spec.Command, sub),
				Hint:    i18n.T(locale, "commands.err.sub_unknown_hint", subNamesHint(subs)),
			}
		}
		return s.Name, *s, argv, nil
	}

	// sub not given: locate first token that is not a global json/help flag.
	idx := -1
	for i, tok := range argv {
		if tok != "-j" && tok != "--json" && tok != "-h" && tok != "--help" {
			idx = i
			break
		}
	}
	if idx < 0 {
		return "", CLISubcommand{}, nil, &CLIError{
			Message: i18n.T(locale, "commands.err.sub_required", spec.Command),
			Hint:    i18n.T(locale, "commands.err.sub_required_hint", subNamesHint(subs)),
		}
	}
	if s := matchSubName(subs, argv[idx]); s != nil {
		rest := make([]string, 0, len(argv)-1)
		rest = append(rest, argv[:idx]...)
		rest = append(rest, argv[idx+1:]...)
		return s.Name, *s, rest, nil
	}
	for i := range subs {
		if subs[i].Implicit {
			return subs[i].Name, subs[i], argv, nil
		}
	}
	return "", CLISubcommand{}, nil, &CLIError{
		Message: i18n.T(locale, "commands.err.sub_unknown", spec.Command, argv[idx]),
		Hint:    i18n.T(locale, "commands.err.sub_unknown_hint", subNamesHint(subs)),
	}
}

// PreviewCLITerminal validates and resolves `ihub <command> <args...>` locally without
// executing the plugin. Returns (subName, restArgv, helpText, cliErr):
//   - helpText != "" when the user asked for --help/-h (print it and exit 0)
//   - parse errors return a non-nil CLIError whose Message is the error and Hint the usage line
//     (exit code 2 in terminal)
func (m *Manager) PreviewCLITerminal(command string, args []string, locale string) (string, []string, string, *CLIError) {
	entry, ok := m.findCLIEntry(command, locale)
	if !ok {
		names := m.CLINames(locale)
		hint := i18n.T(locale, "commands.err.command_unknown_hint")
		if len(names) > 0 {
			hint += "\n" + i18n.T(locale, "commands.available") + " " + strings.Join(names, ", ")
		}
		return "", nil, "", &CLIError{Message: i18n.T(locale, "commands.err.command_unknown", command), Hint: hint}
	}
	subName, leaf, rest, subErr := resolveCLISubcommand(&entry.spec, "", args, locale)
	if subErr != nil {
		if len(entry.spec.Subcommands) > 0 && argvHasHelpFlag(args) {
			return "", args, buildCLIFaceUsage(&entry.spec, locale), nil
		}
		return "", nil, "", subErr
	}
	prog := "ihub " + entry.spec.Command
	if len(entry.spec.Subcommands) > 0 && subName != "" {
		prog += " " + subName
	}
	outcome := parseCLILeafArgs(leaf.Params, prog, rest, locale)
	if outcome.errMsg != "" {
		return "", nil, "", &CLIError{Message: outcome.errMsg, Hint: firstNonEmptyLine(outcome.usage, prog+" --help")}
	}
	if outcome.help {
		return subName, rest, outcome.usage, nil
	}
	return subName, rest, "", nil
}

type cliParseOutcome struct {
	values  map[string]any
	provide map[string]bool
	asJSON  bool
	help    bool
	usage   string
	errMsg  string
}

func isNegativeNumberToken(tok string) bool {
	if len(tok) < 2 || tok[0] != '-' {
		return false
	}
	rest := tok[1:]
	digits := false
	for _, r := range rest {
		if r >= '0' && r <= '9' {
			digits = true
			continue
		}
		if r == '.' {
			continue
		}
		return false
	}
	return digits
}

func convertCLIToken(tok, typ string) (any, error) {
	switch typ {
	case "str", "":
		return tok, nil
	case "int":
		n, err := strconv.Atoi(tok)
		if err != nil {
			return nil, fmt.Errorf("%q is not an integer", tok)
		}
		return n, nil
	case "float":
		f, err := strconv.ParseFloat(tok, 64)
		if err != nil {
			return nil, fmt.Errorf("%q is not a number", tok)
		}
		return f, nil
	case "bool":
		b, err := strconv.ParseBool(strings.ToLower(tok))
		if err != nil {
			return nil, fmt.Errorf("%q is not a boolean", tok)
		}
		return b, nil
	}
	return tok, nil
}

func choiceAllowed(choices []any, v any) bool {
	if len(choices) == 0 {
		return true
	}
	vs := fmt.Sprint(v)
	for _, c := range choices {
		if cs, ok := c.(string); ok && cs == fmt.Sprint(v) {
			return true
		}
		if fmt.Sprint(c) == vs {
			return true
		}
	}
	return false
}

func formatCLIScalar(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		return strconv.FormatBool(x)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case float32:
		return strconv.FormatFloat(float64(x), 'f', -1, 32)
	default:
		return fmt.Sprint(x)
	}
}

func positionalUsageToken(p CLIParam) string {
	base := "<" + p.Name + ">"
	switch p.Nargs {
	case "*":
		return "[<" + p.Name + ">...]"
	case "+":
		return base + "..."
	}
	if !p.resolvedRequired() {
		return "[" + base + "]"
	}
	return base
}

func buildCLIUsage(prog string, params []CLIParam, locale string) string {
	var b strings.Builder
	line := prog
	hasFlags := false
	var posParams, flagParams []CLIParam
	for _, p := range params {
		if p.Positional {
			posParams = append(posParams, p)
		} else {
			flagParams = append(flagParams, p)
			hasFlags = true
		}
	}
	if hasFlags {
		line += " [options]"
	}
	for _, p := range posParams {
		line += " " + positionalUsageToken(p)
	}
	b.WriteString(i18n.T(locale, "commands.usage.title") + " " + line + "\n")

	if len(posParams) > 0 {
		b.WriteString("\n" + i18n.T(locale, "commands.usage.args") + "\n")
		for _, p := range posParams {
			b.WriteString("  " + formatArgHelpColumn(positionalUsageToken(p), p, locale) + "\n")
		}
	}

	b.WriteString("\n" + i18n.T(locale, "commands.usage.opts") + "\n")
	b.WriteString("  -h, --help            " + i18n.T(locale, "commands.usage.help_help") + "\n")
	b.WriteString("  -j, --json            " + i18n.T(locale, "commands.usage.json_help") + "\n")
	for _, p := range flagParams {
		var labels []string
		if p.Short != "" {
			labels = append(labels, "-"+p.Short)
		}
		labels = append(labels, p.flagLabel())
		col := strings.Join(labels, ", ")
		if p.paramType() != "bool" {
			col += " <" + p.Name + ">"
		}
		b.WriteString("  " + formatArgHelpColumn(col, p, locale) + "\n")
	}
	return strings.TrimRight(b.String(), "\n") + "\n"
}

func formatArgHelpColumn(col string, p CLIParam, locale string) string {
	h := p.Help.Resolve(locale, "")
	var notes []string
	if len(p.Choices) > 0 {
		cs := make([]string, len(p.Choices))
		for i, c := range p.Choices {
			cs[i] = formatCLIScalar(c)
		}
		notes = append(notes, "choices: "+strings.Join(cs, ", "))
	}
	if p.HasDefault {
		notes = append(notes, "default: "+formatCLIScalar(p.Default))
	}
	if len(notes) > 0 {
		if h != "" {
			h += " "
		}
		h += "(" + strings.Join(notes, "; ") + ")"
	}
	if h == "" {
		return col
	}
	const width = 22
	if utf8.RuneCountInString(col) < width {
		pad := width - utf8.RuneCountInString(col)
		return col + strings.Repeat(" ", pad) + h
	}
	return col + "\n" + strings.Repeat(" ", width) + h
}

// parseCLILeafArgs is the single argv parser shared by `ihub <cmd>` and POST /api/commands/run.
func parseCLILeafArgs(params []CLIParam, prog string, argv []string, locale string) cliParseOutcome {
	out := cliParseOutcome{
		values:  make(map[string]any, len(params)),
		provide: make(map[string]bool, len(params)),
		usage:   buildCLIUsage(prog, params, locale),
	}

	longFlags := map[string]CLIParam{}
	shortFlags := map[string]CLIParam{}
	for _, p := range params {
		if p.Positional {
			continue
		}
		longFlags[p.flagLabel()] = p
		// Also accept --snake_case spelling for convenience.
		longFlags["--"+p.Name] = p
		if p.Short != "" {
			shortFlags["-"+p.Short] = p
		}
	}

	flagVals := map[string]any{}
	flagProvided := map[string]bool{}
	posTokens := []string{}
	endFlags := false

	fail := func(msg string) cliParseOutcome {
		out.errMsg = msg
		return out
	}

	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		if endFlags {
			posTokens = append(posTokens, tok)
			continue
		}
		if tok == "--" {
			endFlags = true
			continue
		}
		if tok == "-h" || tok == "--help" {
			out.help = true
			continue
		}
		if tok == "-j" || tok == "--json" {
			out.asJSON = true
			continue
		}

		if strings.HasPrefix(tok, "--") && len(tok) > 2 {
			namePart, eqVal, hasEq := strings.Cut(tok, "=")
			p, ok := longFlags[namePart]
			if !ok {
				return fail(fmt.Sprintf("unknown option %s", namePart))
			}
			if p.paramType() == "bool" {
				if hasEq {
					return fail(fmt.Sprintf("option %s takes no value", namePart))
				}
				flagVals[p.Name] = true
				flagProvided[p.Name] = true
				continue
			}
			valStr := eqVal
			if !hasEq {
				i++
				if i >= len(argv) {
					return fail(fmt.Sprintf("option %s expects a value", namePart))
				}
				valStr = argv[i]
			}
			cv, err := convertCLIToken(valStr, p.paramType())
			if err != nil || !choiceAllowed(p.Choices, cv) {
				if err != nil {
					return fail(fmt.Sprintf("option %s: %v", namePart, err))
				}
				return fail(fmt.Sprintf("option %s: invalid choice %q", namePart, valStr))
			}
			flagVals[p.Name] = cv
			flagProvided[p.Name] = true
			continue
		}

		if strings.HasPrefix(tok, "-") && len(tok) > 1 && !isNegativeNumberToken(tok) {
			namePart, eqVal, hasEq := strings.Cut(tok, "=")
			p, ok := shortFlags[namePart]
			if ok {
				if p.paramType() == "bool" {
					if hasEq {
						return fail(fmt.Sprintf("option %s takes no value", namePart))
					}
					flagVals[p.Name] = true
					flagProvided[p.Name] = true
					continue
				}
				valStr := eqVal
				if !hasEq {
					i++
					if i >= len(argv) {
						return fail(fmt.Sprintf("option %s expects a value", namePart))
					}
					valStr = argv[i]
				}
				cv, err := convertCLIToken(valStr, p.paramType())
				if err != nil || !choiceAllowed(p.Choices, cv) {
					if err != nil {
						return fail(fmt.Sprintf("option %s: %v", namePart, err))
					}
					return fail(fmt.Sprintf("option %s: invalid choice %q", namePart, valStr))
				}
				flagVals[p.Name] = cv
				flagProvided[p.Name] = true
				continue
			}
			// Combined short boolean switches, e.g. -rj (only when no unknown letter).
			if !hasEq && len(tok) > 2 {
				allOK := true
				type pendingFlag struct {
					name   string
					isJSON bool
				}
				var group []pendingFlag
				for _, r := range tok[1:] {
					ch := string(r)
					if ch == "j" {
						group = append(group, pendingFlag{isJSON: true})
						continue
					}
					if sp, found := shortFlags["-"+ch]; found && sp.paramType() == "bool" {
						group = append(group, pendingFlag{name: sp.Name})
						continue
					}
					allOK = false
					break
				}
				if allOK {
					for _, item := range group {
						if item.isJSON {
							out.asJSON = true
						} else {
							flagVals[item.name] = true
							flagProvided[item.name] = true
						}
					}
					continue
				}
			}
			return fail(fmt.Sprintf("unknown option %s", namePart))
		}
		posTokens = append(posTokens, tok)
	}

	if out.help {
		return out
	}

	// Non-positional flags: defaults and required checks.
	for _, p := range params {
		if p.Positional {
			continue
		}
		if flagProvided[p.Name] {
			out.values[p.Name] = flagVals[p.Name]
			out.provide[p.Name] = true
			continue
		}
		if p.paramType() == "bool" {
			if p.HasDefault {
				out.values[p.Name] = p.Default
			} else {
				out.values[p.Name] = false
			}
			out.provide[p.Name] = true
			continue
		}
		if p.HasDefault {
			out.values[p.Name] = p.Default
			out.provide[p.Name] = true
			continue
		}
		if p.resolvedRequired() {
			return fail(fmt.Sprintf("the following argument is required: %s", p.flagLabel()))
		}
	}

	// Positional parameters consume remaining tokens in declaration order.
	posIdx := 0
	for _, p := range params {
		if !p.Positional {
			continue
		}
		switch p.Nargs {
		case "*", "+":
			rawRest := posTokens[posIdx:]
			posIdx = len(posTokens)
			if len(rawRest) == 0 {
				if p.HasDefault {
					out.values[p.Name] = p.Default
					out.provide[p.Name] = true
					continue
				}
				if p.Nargs == "+" || p.resolvedRequired() {
					return fail(fmt.Sprintf("the following argument is required: %s", p.Name))
				}
				out.values[p.Name] = []any{}
				out.provide[p.Name] = false // empty multi-value: omit from query/body unless explicitly declared
				continue
			}
			arr := make([]any, len(rawRest))
			for j, tok := range rawRest {
				cv, err := convertCLIToken(tok, p.paramType())
				if err != nil || !choiceAllowed(p.Choices, cv) {
					if err != nil {
						return fail(fmt.Sprintf("argument %s: %v", p.Name, err))
					}
					return fail(fmt.Sprintf("argument %s: invalid choice %q", p.Name, tok))
				}
				arr[j] = cv
			}
			out.values[p.Name] = arr
			out.provide[p.Name] = true
		default: // "" or "?"
			if posIdx < len(posTokens) {
				tok := posTokens[posIdx]
				posIdx++
				cv, err := convertCLIToken(tok, p.paramType())
				if err != nil || !choiceAllowed(p.Choices, cv) {
					if err != nil {
						return fail(fmt.Sprintf("argument %s: %v", p.Name, err))
					}
					return fail(fmt.Sprintf("argument %s: invalid choice %q", p.Name, tok))
				}
				out.values[p.Name] = cv
				out.provide[p.Name] = true
			} else if p.HasDefault {
				out.values[p.Name] = p.Default
				out.provide[p.Name] = true
			} else if p.resolvedRequired() {
				return fail(fmt.Sprintf("the following argument is required: %s", p.Name))
			}
		}
	}

	if posIdx < len(posTokens) {
		return fail("unrecognized arguments: " + strings.Join(posTokens[posIdx:], " "))
	}
	return out
}

// RunCLICommand executes a declared plugin command for the launcher / HTTP API
// (POST /api/commands/run). Interactive leaves are refused here (allowInteractive=false).
func (m *Manager) RunCLICommand(ctx context.Context, command, sub string, argv []string, locale string) (CLIRunResult, *CLIError) {
	return m.runCLI(ctx, command, sub, argv, locale, false)
}

// RunCLITerminal executes a declared plugin command for `ihub <cmd>` local fallback.
func (m *Manager) RunCLITerminal(ctx context.Context, command, sub string, argv []string, locale string) (CLIRunResult, *CLIError) {
	return m.runCLI(ctx, command, sub, argv, locale, true)
}

func (m *Manager) runCLI(ctx context.Context, command, sub string, argv []string, locale string, allowInteractive bool) (CLIRunResult, *CLIError) {
	locale = i18n.NormalizeLocale(locale)
	if locale == "" {
		locale = i18n.ResolveLocale("", m.loadConfigFile().Locale)
	}
	command = strings.TrimSpace(command)
	if command == "" {
		return CLIRunResult{}, &CLIError{Message: i18n.T(locale, "commands.err.command_required")}
	}
	if len(argv) > CLIMaxArgvTokens || argvCharCount(argv) > CLIMaxArgvChars {
		return CLIRunResult{}, &CLIError{Message: i18n.T(locale, "commands.err.argv_too_long")}
	}
	if argv == nil {
		argv = []string{}
	}

	entry, ok := m.findCLIEntry(command, locale)
	if !ok {
		return CLIRunResult{}, &CLIError{
			Message: i18n.T(locale, "commands.err.command_unknown", command),
			Hint:    i18n.T(locale, "commands.err.command_unknown_hint"),
		}
	}

	subName, leaf, rest, subErr := resolveCLISubcommand(&entry.spec, sub, argv, locale)
	if subErr != nil {
		if sub == "" && len(entry.spec.Subcommands) > 0 && argvHasHelpFlag(argv) {
			return CLIRunResult{
				OK: true, Exit: 0, Command: entry.spec.Command, Sub: "",
				Argv: append([]string{}, argv...), Text: buildCLIFaceUsage(&entry.spec, locale),
			}, nil
		}
		return CLIRunResult{}, subErr
	}
	prog := "ihub " + entry.spec.Command
	if len(entry.spec.Subcommands) > 0 && subName != "" {
		prog += " " + subName
	}
	if entry.spec.Interactive || leaf.Interactive {
		if !allowInteractive {
			return CLIRunResult{}, &CLIError{
				Message: i18n.T(locale, "commands.err.interactive", prog),
				Hint:    i18n.T(locale, "commands.err.interactive_hint", prog),
			}
		}
	}

	started := time.Now()
	route := leafParamsAndRoute(&entry.spec, leaf, len(entry.spec.Subcommands) > 0)
	outcome := parseCLILeafArgs(route.params, prog, rest, locale)

	res := CLIRunResult{
		OK:      false,
		Exit:    0,
		Command: entry.spec.Command,
		Sub:     subName,
		Argv:    append([]string{}, rest...),
	}

	if outcome.help {
		res.OK = true
		res.Exit = 0
		res.Text = outcome.usage
		res.DurationMS = time.Since(started).Milliseconds()
		return res, nil
	}
	if outcome.errMsg != "" {
		res.Exit = 2
		res.Error = i18n.T(locale, "commands.err.bad_args", prog) + ": " + outcome.errMsg
		res.Stderr = outcome.usage
		res.Hint = i18n.T(locale, "commands.err.bad_args_hint", prog)
		if outcome.asJSON {
			res.Text = prettyJSONNoEscape(map[string]any{"ok": false, "error": res.Error, "hint": res.Hint})
		}
		res.DurationMS = time.Since(started).Milliseconds()
		return res, nil
	}

	finalPath, query, bodyMap, reqErr := buildCLIRoute(route.method, route.path, route.params, outcome)
	if reqErr != nil {
		res.Exit = 2
		res.Error = i18n.T(locale, "commands.err.bad_args", prog) + ": " + reqErr.Error()
		res.Hint = i18n.T(locale, "commands.err.bad_args_hint", prog)
		if outcome.asJSON {
			res.Text = prettyJSONNoEscape(map[string]any{"ok": false, "error": res.Error, "hint": res.Hint})
		}
		res.DurationMS = time.Since(started).Milliseconds()
		return res, nil
	}

	timeoutSec := route.timeoutSeconds
	if timeoutSec <= 0 {
		timeoutSec = defaultCLITimeoutSeconds
	}
	timeout := time.Duration(timeoutSec) * time.Second
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	baseClient, _, token, err := m.clientAndProxy(runCtx, entry.pluginID, locale)
	if err != nil {
		res.Exit = 1
		res.Error = i18n.T(locale, "commands.err.request_failed", err)
		res.DurationMS = time.Since(started).Milliseconds()
		if outcome.asJSON {
			res.Text = prettyJSONNoEscape(map[string]any{"ok": false, "error": res.Error})
		}
		return res, nil
	}
	hc := *baseClient
	hc.Timeout = timeout

	var reqBody io.Reader
	if bodyMap != nil {
		raw, _ := json.Marshal(bodyMap)
		reqBody = bytes.NewReader(raw)
	}
	targetURL := "http://plugin.local" + finalPath
	if len(query) > 0 {
		targetURL += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(runCtx, route.method, targetURL, reqBody)
	if err != nil {
		res.Exit = 1
		res.Error = i18n.T(locale, "commands.err.request_failed", err)
		res.DurationMS = time.Since(started).Milliseconds()
		return res, nil
	}
	if token != "" {
		req.Header.Set("X-IHub-Token", token)
	}
	req.Header.Set("X-IHub-Locale", locale)
	req.Header.Set("Accept", "application/json")
	if bodyMap != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}

	resp, err := hc.Do(req)
	if err != nil {
		res.Exit = 1
		res.Error = i18n.T(locale, "commands.err.request_failed", err)
		res.DurationMS = time.Since(started).Milliseconds()
		if outcome.asJSON {
			res.Text = prettyJSONNoEscape(map[string]any{"ok": false, "error": res.Error})
		}
		return res, nil
	}
	defer resp.Body.Close()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxCLIBodyRead+1))
	bodyTruncated := false
	if int64(len(rawBody)) > maxCLIBodyRead {
		rawBody = rawBody[:maxCLIBodyRead]
		bodyTruncated = true
	}
	res.Data = nil
	if len(bytes.TrimSpace(rawBody)) > 0 {
		var parsed any
		if json.Unmarshal(rawBody, &parsed) == nil {
			res.Data = parsed
		}
	}

	httpOK := resp.StatusCode >= 200 && resp.StatusCode < 300 && readErr == nil
	if mdata, isMap := res.Data.(map[string]any); isMap {
		if okVal, present := mdata["ok"]; present {
			if b, isBool := okVal.(bool); isBool && !b {
				httpOK = false
			}
		}
	}

	if httpOK {
		res.Text = renderCLIText(route.format, route.textField, rawBody, res.Data, outcome.asJSON, locale)
	} else if res.Data == nil {
		res.Text = string(rawBody)
	}
	res.Text, res.Truncated = clipCLIText(res.Text)
	res.Truncated = res.Truncated || bodyTruncated

	if httpOK {
		res.OK = true
		res.Exit = 0
	} else {
		res.OK = false
		res.Exit = 1
		if mdata, isMap := res.Data.(map[string]any); isMap {
			res.Error, _ = mdata["error"].(string)
			res.Hint, _ = mdata["hint"].(string)
		}
		if res.Error == "" {
			res.Error = i18n.T(locale, "commands.err.http_status", resp.StatusCode)
		}
		if res.Hint == "" {
			firstLine := strings.TrimSpace(strings.SplitN(string(rawBody), "\n", 2)[0])
			if firstLine != "" && !strings.HasPrefix(firstLine, "{") {
				runes := []rune(firstLine)
				if len(runes) > 200 {
					firstLine = string(runes[:200])
				}
				res.Hint = firstLine
			}
		}
	}
	res.DurationMS = time.Since(started).Milliseconds()
	return res, nil
}

func buildCLIRoute(method, pathTemplate string, params []CLIParam, outcome cliParseOutcome) (string, url.Values, map[string]any, error) {
	u, err := url.Parse(pathTemplate)
	if err != nil {
		return "", nil, nil, err
	}
	basePath := u.Path
	query := u.Query()
	bodyMap := map[string]any{}

	// Substitute path placeholders first (also match `in: path` params by target key).
	for _, match := range pathParamPattern.FindAllStringSubmatch(basePath, -1) {
		name := match[1]
		val, provided := outcome.values[name]
		if !provided || val == nil {
			return "", nil, nil, fmt.Errorf("path parameter {%s} is required", name)
		}
		basePath = strings.ReplaceAll(basePath, "{"+name+"}", url.PathEscape(formatCLIScalar(val)))
	}

	for _, p := range params {
		mode := inMode(p, u.Path, method)
		if mode == "path" {
			continue
		}
		val, ok := outcome.values[p.Name]
		if !ok || val == nil || !outcome.provide[p.Name] {
			continue
		}
		target := p.targetKey()
		switch arr := val.(type) {
		case []any:
			if len(arr) == 0 {
				continue
			}
			if p.HasJoin || p.Join != "" {
				parts := make([]string, len(arr))
				for i, item := range arr {
					parts[i] = formatCLIScalar(item)
				}
				joined := strings.Join(parts, p.Join)
				if mode == "query" {
					query.Set(target, joined)
				} else {
					bodyMap[target] = joined
				}
			} else if mode == "query" {
				for _, item := range arr {
					query.Add(target, formatCLIScalar(item))
				}
			} else {
				bodyMap[target] = arr
			}
		default:
			if mode == "query" {
				query.Set(target, formatCLIScalar(val))
			} else {
				bodyMap[target] = val
			}
		}
	}

	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		return basePath, query, bodyMap, nil
	default:
		if len(bodyMap) == 0 {
			return basePath, query, nil, nil
		}
		return basePath, query, bodyMap, nil
	}
}

func inMode(p CLIParam, basePath, method string) string {
	if p.In != "" {
		return p.In
	}
	if strings.Contains(basePath, "{"+p.Name+"}") {
		return "path"
	}
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodDelete, http.MethodOptions:
		return "query"
	default:
		return "body"
	}
}

func argvCharCount(argv []string) int {
	n := 0
	for _, s := range argv {
		n += len(s) + 1
	}
	return n
}

func prettyJSONNoEscape(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return fmt.Sprint(v)
	}
	return strings.TrimRight(buf.String(), "\n")
}

func clipCLIText(s string) (string, bool) {
	if len(s) <= maxCLITextOutput {
		return s, false
	}
	n := maxCLITextOutput
	for n > 0 && !utf8.ValidString(s[:n]) {
		n--
	}
	return s[:n], true
}

func firstNonEmptyLine(usage, fallback string) string {
	for _, line := range strings.Split(usage, "\n") {
		if strings.TrimSpace(line) != "" {
			return line
		}
	}
	return fallback
}
