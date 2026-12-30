// Package cards is the in-process homepage-compatible engine behind the
// built-in `services` and `links` capabilities (one shared engine, two YAML files).
package cards

// Kind identifies which of the two config files a Store operates on.
type Kind string

const (
	KindServices Kind = "services"
	KindLinks    Kind = "links"
)

// KindSpec mirrors the per-file behavior differences.
type KindSpec struct {
	Key      Kind
	Prefix   string // cell ID prefix: "svc" or "link"
	FileName string // services.yaml / links.yaml
	Widgets  bool   // services read widget/widgets; links never do
	Icon     string
}

// Spec returns the immutable KindSpec for a kind.
func Spec(kind Kind) KindSpec {
	if kind == KindLinks {
		return KindSpec{Key: KindLinks, Prefix: "link", FileName: "links.yaml", Widgets: false, Icon: "bookmark"}
	}
	return KindSpec{Key: KindServices, Prefix: "svc", FileName: "services.yaml", Widgets: true, Icon: "server"}
}

// Mapping describes one label <- JSON path mapping in a widget.
type Mapping struct {
	Field  string `json:"field"`
	Label  string `json:"label"`
	Unit   string `json:"unit"`
	Format string `json:"format"`
	I18n   string `json:"-"`
}

// Rule is one homepage `highlight` threshold rule.
type Rule struct {
	Field     string `json:"field"`
	When      string `json:"when"`
	Value     any    `json:"value"`
	Status    string `json:"status"` // ok | warn | alert
	Key       string `json:"key"`    // numeric | string
	ValueOnly bool   `json:"value_only"`
	Silent    bool   `json:"silent,omitempty"`
}

// BasicAuth holds HTTP basic credentials (secrets never serialized to JSON).
type BasicAuth struct {
	Username string `json:"username"`
	Password string `json:"-"`
}

// Widget is one resolved widget block (type + url + credentials + mappings + rules).
type Widget struct {
	Type        string            `json:"type"`
	URL         string            `json:"url"`
	FallbackURL string            `json:"-"`
	Node        string            `json:"-"`
	Transform   string            `json:"-"`
	Headers     map[string]string `json:"headers"`
	Auth        *BasicAuth        `json:"-"`
	Mappings    []Mapping         `json:"mappings"`
	Rules       []Rule            `json:"rules,omitempty"`
	Refresh     int               `json:"refresh"`
	Timeout     int               `json:"timeout"`
	HideErrors  bool              `json:"hide_errors"`
	Insecure    bool              `json:"-"`
}

// Entry is one normalized service or bookmark entry.
type Entry struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Href        string   `json:"href"`
	Description string   `json:"description"`
	Icon        string   `json:"icon"`
	Abbr        string   `json:"abbr"`
	Enabled     bool     `json:"enabled"`
	Group       string   `json:"group"`
	Ping        string   `json:"ping"`
	Monitor     string   `json:"monitor"`
	Widgets     []Widget `json:"widgets"`
	HrefLAN     string   `json:"href_lan"`
	HrefWAN     string   `json:"href_wan"`
	StatusStyle string   `json:"status_style"`
	IconsOnly   bool     `json:"icons_only"`
	ProxmoxNode string   `json:"proxmox_node,omitempty"`
	ProxmoxVMID string   `json:"proxmox_vmid,omitempty"`
	ProxmoxType string   `json:"proxmox_type,omitempty"`
}

// Group is a named group of entries.
type Group struct {
	Name    string  `json:"name"`
	Entries []Entry `json:"entries"`
}

// Config is the parsed result of a services.yaml or links.yaml file.
type Config struct {
	Groups   []Group `json:"groups"`
	Warnings []string `json:"warnings"`
	Path     string  `json:"path"`
}

// Block is one label -> value metric chip.
type Block struct {
	Label     string `json:"label"`
	Value     string `json:"value"`
	Tone      string `json:"tone,omitempty"`
	ValueOnly bool   `json:"valueOnly,omitempty"`
}

// DetailItem is one row inside a cell.
type DetailItem struct {
	Text        string `json:"text"`
	Href        string `json:"href,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Description string `json:"description,omitempty"`
	HrefLAN     string `json:"href_lan,omitempty"`
	HrefWAN     string `json:"href_wan,omitempty"`
}

// SourceError describes an upstream failure without faking green.
type SourceError struct {
	Message string `json:"message"`
	Hint    string `json:"hint,omitempty"`
}

// Cell is a wall cell produced by the in-process engine. server.go converts it
// into its wire Cell type without creating an import cycle.
type Cell struct {
	ID         string
	Title      string
	Status     string
	Summary    string
	UpdatedAt  int64 // epoch seconds
	Href       string
	Zone       string
	Order      int
	StaleAfter int
	Source     string
	Detail     []DetailItem
	Blocks     []Block
	Icon       string
	Variant    string
	Abbr       string
	SourceErr  *SourceError
}

type outcome struct {
	OK      bool
	Status  string
	Summary string
	Detail  []DetailItem
	Blocks  []Block
	Icon    string
	Variant string
	Abbr    string
	ErrMsg  string
	ErrHint string
}
