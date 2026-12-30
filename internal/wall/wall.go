// Package wall merges human-authored wall configuration in ihub.yaml
// (comment-preserving via yaml.v3) with machine-written 2D layout state in
// state/layout.json (coordinates, folders, region spans/collapsed) using
// optimistic concurrency via ETag / base_version (412 Precondition Failed).
package wall

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/inkandcoin/ihub/internal/config"
	"gopkg.in/yaml.v3"
)

// ErrConflict indicates an If-Match / base_version mismatch (HTTP 412).
var ErrConflict = errors.New("etag conflict")

// LayoutEntry holds one item's page and 12-column grid coordinates.
type LayoutEntry struct {
	Page int `json:"page"`
	X    int `json:"x"`
	Y    int `json:"y"`
	W    int `json:"w"`
	H    int `json:"h"`
}

// Folder groups icon-tier items into one 1x1 slot on the wall.
type Folder struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	MemberIDs []string `json:"memberIds"`
}

// Region is a titled 12-column-span container on one wall page.
type Region struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Page      int    `json:"page"`
	Span      int    `json:"span"`
	Collapsed bool   `json:"collapsed,omitempty"`
}

// RegionLayoutState stores the machine-managed span & collapsed state of a region in state/layout.json.
type RegionLayoutState struct {
	Span      int  `json:"span"`
	Collapsed bool `json:"collapsed,omitempty"`
}

// LayoutDocument represents ~/.ihub/state/layout.json.
type LayoutDocument struct {
	Version int                          `json:"version"`
	Layout  map[string]LayoutEntry       `json:"layout"`
	Folders []Folder                     `json:"folders"`
	Regions map[string]RegionLayoutState `json:"regions"`
}

// PresentationConfig matches the wire shape consumed by the 2D Bento Wall (`Dashboard.tsx` & `panelPrefs.ts`).
type PresentationConfig struct {
	Theme        string                 `json:"theme"`
	Skin         string                 `json:"skin"`
	Packing      string                 `json:"packing"`
	PageMode     string                 `json:"pageMode"`
	PageNav      string                 `json:"pageNav"`
	PageNavAlign string                 `json:"pageNavAlign"`
	PageLabel    string                 `json:"pageLabel"`
	PageRows     int                    `json:"pageRows"`
	Sizes        map[string]string      `json:"sizes"`
	Hidden       []string               `json:"hidden"`
	Layout       map[string]LayoutEntry `json:"layout"`
	Folders      []Folder               `json:"folders"`
	Regions      []Region               `json:"regions"`
	Groups       map[string]string      `json:"groups"`
	Pages        []string               `json:"pages"`
	Order        []string               `json:"order"`
}

// Result is the envelope returned by GET/POST /api/dashboard/wall.
type Result struct {
	OK       bool               `json:"ok"`
	Version  string             `json:"version"`
	Config   PresentationConfig `json:"config"`
	Warnings []string           `json:"warnings"`
	Paths    map[string]string  `json:"paths"`
}

// Store owns wall config and layout persistence for a given Paths root.
type Store struct {
	paths config.Paths
}

// NewStore creates a Store bound to paths.
func NewStore(paths config.Paths) *Store {
	return &Store{paths: paths}
}

// Read returns the merged wall presentation (ihub.yaml + state/layout.json) and composite version ETag.
func (s *Store) Read() (Result, error) {
	cfg, yamlETag, err := config.LoadFrom(s.paths.ConfigFile)
	if err != nil {
		return Result{}, err
	}
	layoutDoc, layoutETag, err := s.LoadLayout()
	if err != nil {
		return Result{}, err
	}

	regions := make([]Region, 0, len(cfg.Wall.Regions))
	for _, decl := range cfg.Wall.Regions {
		st, ok := layoutDoc.Regions[decl.ID]
		span := st.Span
		if !ok || span < 1 || span > 12 {
			span = 12
		}
		regions = append(regions, Region{
			ID:        decl.ID,
			Name:      decl.Name,
			Page:      decl.Page,
			Span:      span,
			Collapsed: st.Collapsed,
		})
	}

	version := compositeVersion(yamlETag, layoutETag)
	return Result{
		OK:      true,
		Version: version,
		Config: PresentationConfig{
			Theme:        cfg.Wall.Theme,
			Skin:         cfg.Wall.Skin,
			Packing:      cfg.Wall.Packing,
			PageMode:     cfg.Wall.PageMode,
			PageNav:      cfg.Wall.PageNav,
			PageNavAlign: cfg.Wall.PageNavAlign,
			PageLabel:    cfg.Wall.PageLabel,
			PageRows:     cfg.Wall.PageRows,
			Sizes:        nonNilMap(cfg.Wall.Sizes),
			Hidden:       nonNilStrings(cfg.Wall.Hidden),
			Layout:       nonNilLayout(layoutDoc.Layout),
			Folders:      nonNilFolders(layoutDoc.Folders),
			Regions:      regions,
			Groups:       nonNilMap(cfg.Wall.Groups),
			Pages:        nonNilStrings(cfg.Wall.Pages),
			Order:        nonNilStrings(cfg.Wall.Order),
		},
		Warnings: []string{},
		Paths: map[string]string{
			"yaml":   s.paths.ConfigFile,
			"layout": s.paths.LayoutFile,
		},
	}, nil
}

// Save splits the incoming PresentationConfig back into its two clean owners:
//   - human presentation & membership (theme, skin, packing, sizes, hidden, region names, groups) -> ihub.yaml (comments preserved!)
//   - drag coordinates, folders, region spans/collapsed -> state/layout.json (atomic)
func (s *Store) Save(next PresentationConfig, baseVersion string) (Result, error) {
	cur, err := s.Read()
	if err != nil {
		return Result{}, err
	}
	if err := checkIfMatch(baseVersion, cur.Version); err != nil {
		return Result{}, err
	}

	regionDecls := make([]config.WallRegionDecl, 0, len(next.Regions))
	regionState := make(map[string]RegionLayoutState, len(next.Regions))
	for _, r := range next.Regions {
		if strings.TrimSpace(r.ID) == "" {
			continue
		}
		span := r.Span
		if span < 1 || span > 12 {
			span = 12
		}
		regionDecls = append(regionDecls, config.WallRegionDecl{
			ID:   r.ID,
			Name: r.Name,
			Page: r.Page,
		})
		regionState[r.ID] = RegionLayoutState{
			Span:      span,
			Collapsed: r.Collapsed,
		}
	}

	// 1. Update human-owned wall fields in ihub.yaml while preserving comments and cards/pages/order.
	_, err = config.PatchYAML(s.paths.ConfigFile, func(doc *yaml.Node) error {
		setStr := func(key, val string) error {
			if val == "" {
				return nil
			}
			return config.SetYAMLPath(doc, []string{"wall", key}, &yaml.Node{
				Kind: yaml.ScalarNode, Tag: "!!str", Value: val,
			})
		}
		if err := setStr("theme", next.Theme); err != nil {
			return err
		}
		if err := setStr("skin", next.Skin); err != nil {
			return err
		}
		if err := setStr("packing", next.Packing); err != nil {
			return err
		}
		if err := setStr("page_mode", next.PageMode); err != nil {
			return err
		}
		if err := setStr("page_nav", next.PageNav); err != nil {
			return err
		}
		if err := setStr("page_nav_align", next.PageNavAlign); err != nil {
			return err
		}
		if err := setStr("page_label", next.PageLabel); err != nil {
			return err
		}
		var rowsNode yaml.Node
		_ = rowsNode.Encode(next.PageRows)
		if err := config.SetYAMLPath(doc, []string{"wall", "page_rows"}, &rowsNode); err != nil {
			return err
		}

		encodeInto := func(key string, v any) error {
			var n yaml.Node
			if err := n.Encode(v); err != nil {
				return err
			}
			return config.SetYAMLPath(doc, []string{"wall", key}, &n)
		}
		if err := encodeInto("sizes", nonNilMap(next.Sizes)); err != nil {
			return err
		}
		if err := encodeInto("hidden", nonNilStrings(next.Hidden)); err != nil {
			return err
		}
		if err := encodeInto("regions", regionDecls); err != nil {
			return err
		}
		if err := encodeInto("groups", nonNilMap(next.Groups)); err != nil {
			return err
		}
		if len(next.Pages) > 0 {
			if err := encodeInto("pages", next.Pages); err != nil {
				return err
			}
		}
		if len(next.Order) > 0 {
			if err := encodeInto("order", next.Order); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Result{}, err
	}

	// 2. Atomically write drag/view state to state/layout.json.
	layoutDoc := LayoutDocument{
		Version: 1,
		Layout:  nonNilLayout(next.Layout),
		Folders: nonNilFolders(next.Folders),
		Regions: regionState,
	}
	if _, err := s.SaveLayout(layoutDoc, ""); err != nil {
		return Result{}, err
	}

	return s.Read()
}

// LoadLayout reads ~/.ihub/state/layout.json (returning a clean default if absent).
func (s *Store) LoadLayout() (LayoutDocument, string, error) {
	def := LayoutDocument{
		Version: 1,
		Layout:  map[string]LayoutEntry{},
		Folders: []Folder{},
		Regions: map[string]RegionLayoutState{},
	}
	raw, err := os.ReadFile(s.paths.LayoutFile)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return def, config.ETag(nil), nil
		}
		return def, "", fmt.Errorf("read layout: %w", err)
	}
	var doc LayoutDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		return def, "", fmt.Errorf("parse layout: %w", err)
	}
	if doc.Version <= 0 {
		doc.Version = 1
	}
	doc.Layout = nonNilLayout(doc.Layout)
	doc.Folders = nonNilFolders(doc.Folders)
	if doc.Regions == nil {
		doc.Regions = map[string]RegionLayoutState{}
	}
	return doc, config.ETag(raw), nil
}

// SaveLayout atomically writes state/layout.json with optional If-Match ETag checking.
func (s *Store) SaveLayout(doc LayoutDocument, ifMatch string) (string, error) {
	_, curETag, err := s.LoadLayout()
	if err != nil {
		return "", err
	}
	if err := checkIfMatch(ifMatch, curETag); err != nil {
		return "", err
	}
	if doc.Version <= 0 {
		doc.Version = 1
	}
	doc.Layout = nonNilLayout(doc.Layout)
	doc.Folders = nonNilFolders(doc.Folders)
	if doc.Regions == nil {
		doc.Regions = map[string]RegionLayoutState{}
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal layout: %w", err)
	}
	raw = append(raw, '\n')
	if err := config.WriteFileAtomic(s.paths.LayoutFile, raw, 0o644); err != nil {
		return "", err
	}
	return config.ETag(raw), nil
}

func compositeVersion(a, b string) string {
	return config.ETag([]byte(a + "|" + b))
}

func checkIfMatch(ifMatch, current string) error {
	trimmed := strings.TrimSpace(ifMatch)
	if trimmed == "" || trimmed == "*" {
		return nil
	}
	if trimmed != current {
		return ErrConflict
	}
	return nil
}

func nonNilMap(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func nonNilLayout(m map[string]LayoutEntry) map[string]LayoutEntry {
	if m == nil {
		return map[string]LayoutEntry{}
	}
	return m
}

func nonNilFolders(f []Folder) []Folder {
	if f == nil {
		return []Folder{}
	}
	return f
}
