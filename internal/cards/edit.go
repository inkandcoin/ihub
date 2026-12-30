package cards

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/inkandcoin/ihub/internal/config"
	"gopkg.in/yaml.v3"
)

func strYAMLNode(s string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: s}
}

func findYAMLKey(m *yaml.Node, key string) int {
	if m == nil || m.Kind != yaml.MappingNode {
		return -1
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return i
		}
	}
	return -1
}

func setYAMLKey(m *yaml.Node, key string, val *yaml.Node) {
	if idx := findYAMLKey(m, key); idx >= 0 {
		old := m.Content[idx+1]
		if val.HeadComment == "" {
			val.HeadComment = old.HeadComment
		}
		if val.LineComment == "" {
			val.LineComment = old.LineComment
		}
		m.Content[idx+1] = val
		return
	}
	m.Content = append(m.Content, strYAMLNode(key), val)
}

func delYAMLKey(m *yaml.Node, key string) {
	idx := findYAMLKey(m, key)
	if idx < 0 {
		return
	}
	m.Content = append(m.Content[:idx], m.Content[idx+2:]...)
}

func loadDocNode(path string) (*yaml.Node, *yaml.Node, error) {
	raw, err := os.ReadFile(path)
	doc := &yaml.Node{}
	if err != nil {
		if os.IsNotExist(err) {
			seq := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
			doc.Content = []*yaml.Node{seq}
			return doc, seq, nil
		}
		return nil, nil, err
	}
	if err := yaml.Unmarshal(raw, doc); err != nil {
		return nil, nil, err
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) == 0 || doc.Content[0].Kind != yaml.SequenceNode {
		return nil, nil, errors.New("config root must be a YAML list (homepage format)")
	}
	return doc, doc.Content[0], nil
}

func writeDocNode(path string, doc *yaml.Node) error {
	out, err := yaml.Marshal(doc)
	if err != nil {
		return err
	}
	return config.WriteFileAtomic(path, out, 0o644)
}

func propsOf(val *yaml.Node) *yaml.Node {
	if val == nil {
		return nil
	}
	if val.Kind == yaml.MappingNode {
		return val
	}
	if val.Kind == yaml.SequenceNode {
		for _, item := range val.Content {
			if item.Kind == yaml.MappingNode {
				return item
			}
		}
	}
	return nil
}

func scalarStr(m *yaml.Node, key string) string {
	idx := findYAMLKey(m, key)
	if idx < 0 {
		return ""
	}
	return strings.TrimSpace(m.Content[idx+1].Value)
}

// Save upserts one service or bookmark entry while preserving YAML comments and unrelated keys.
func (s *Store) Save(kind Kind, body map[string]any) (map[string]any, error) {
	spec := Spec(kind)
	title := strField(body["title"], 40)
	if title == "" {
		title = strField(body["id"], 40)
	}
	if title == "" {
		return nil, errors.New("title is required")
	}
	cid := strings.ToLower(strField(body["id"], 48))
	if cid == "" {
		cid = slugify(title)
	}
	if !slugIDRe.MatchString(cid) {
		return nil, fmt.Errorf("invalid entry id %q", cid)
	}
	groupName := strField(body["group"], 24)

	path := filepath.Join(s.dirFor(kind), spec.FileName)
	doc, rootSeq, err := loadDocNode(path)
	if err != nil {
		return nil, err
	}

	var groupSeq *yaml.Node
	for _, item := range rootSeq.Content {
		if idx := findYAMLKey(item, groupName); idx >= 0 {
			groupSeq = item.Content[idx+1]
			if groupSeq.Kind != yaml.SequenceNode {
				groupSeq.Kind = yaml.SequenceNode
				groupSeq.Tag = "!!seq"
				groupSeq.Content = nil
			}
			break
		}
	}
	if groupSeq == nil {
		groupSeq = &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		gmap := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		gmap.Content = []*yaml.Node{strYAMLNode(groupName), groupSeq}
		rootSeq.Content = append(rootSeq.Content, gmap)
	}

	fields := []string{"href", "description", "icon", "abbr", "ping", "siteMonitor"}
	if kind == KindLinks {
		fields = append(fields, "href_lan", "href_wan")
	}

	replaced := false
	for _, item := range groupSeq.Content {
		if item.Kind != yaml.MappingNode {
			continue
		}
		for j := 0; j+1 < len(item.Content); j += 2 {
			labelNode := item.Content[j]
			valNode := item.Content[j+1]
			headProps := propsOf(valNode)
			if headProps == nil {
				continue
			}
			existID := scalarStr(headProps, "id")
			if !(existID == cid || (existID == "" && slugify(labelNode.Value) == cid)) {
				continue
			}
			setYAMLKey(headProps, "id", strYAMLNode(cid))
			for _, k := range fields {
				if val := strField(body[k], 500); val != "" {
					setYAMLKey(headProps, k, strYAMLNode(val))
				} else if _, present := body[k]; present {
					delYAMLKey(headProps, k)
				}
			}
			if wmap := asMap(body["widget"]); wmap != nil {
				// Preserve credentials / extra keys (username, password, node, …) from the existing
				// widget block that the simplified form did not carry, so editing a title never wipes auth.
				if oldW := asMapFromYAML(headProps, "widget"); oldW != nil {
					for k, v := range oldW {
						if _, provided := wmap[k]; !provided {
							wmap[k] = v
						}
					}
				}
				wn := &yaml.Node{}
				if err := wn.Encode(wmap); err != nil {
					return nil, err
				}
				setYAMLKey(headProps, "widget", wn)
			} else if wRaw, present := body["widget"]; present && wRaw == nil {
				delYAMLKey(headProps, "widget")
			}
			if en, ok := body["enabled"].(bool); ok {
				if en {
					delYAMLKey(headProps, "enabled")
				} else {
					setYAMLKey(headProps, "enabled", &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: "false"})
				}
			}
			// Keep wrapper node (preserving comments on the label key) and wrap headProps appropriately.
			newVal := headProps
			if kind == KindLinks {
				seq := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
				seq.Content = append(seq.Content, headProps)
				if valNode.Kind == yaml.SequenceNode {
					for _, extra := range valNode.Content {
						if extra != headProps {
							seq.Content = append(seq.Content, extra)
						}
					}
				}
				newVal = seq
			}
			item.Content[j] = &yaml.Node{Kind: labelNode.Kind, Tag: labelNode.Tag, Style: labelNode.Style, Value: title, HeadComment: labelNode.HeadComment, LineComment: labelNode.LineComment}
			item.Content[j+1] = newVal
			replaced = true
			break
		}
		if replaced {
			break
		}
	}

	if !replaced {
		props := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		setYAMLKey(props, "id", strYAMLNode(cid))
		for _, k := range fields {
			if val := strField(body[k], 500); val != "" {
				setYAMLKey(props, k, strYAMLNode(val))
			}
		}
		if wmap := asMap(body["widget"]); wmap != nil {
			wn := &yaml.Node{}
			_ = wn.Encode(wmap)
			setYAMLKey(props, "widget", wn)
		}
		if en, ok := body["enabled"].(bool); ok && !en {
			setYAMLKey(props, "enabled", &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: "false"})
		}
		var valNode *yaml.Node = props
		if kind == KindLinks {
			valNode = &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq", Content: []*yaml.Node{props}}
		}
		entryMap := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", Content: []*yaml.Node{strYAMLNode(title), valNode}}
		groupSeq.Content = append(groupSeq.Content, entryMap)
	}

	if err := writeDocNode(path, doc); err != nil {
		return nil, err
	}
	if kind == KindServices {
		s.invalidateServices()
	}
	return map[string]any{"ok": true, "id": cid, "title": title, "group": groupName, "replaced": replaced, "path": path}, nil
}

// Remove deletes one entry by id or slugified label while preserving YAML comments.
func (s *Store) Remove(kind Kind, cardID string) (map[string]any, error) {
	if !slugIDRe.MatchString(cardID) {
		return nil, errors.New("invalid entry id")
	}
	spec := Spec(kind)
	path := filepath.Join(s.dirFor(kind), spec.FileName)
	doc, rootSeq, err := loadDocNode(path)
	if err != nil {
		return nil, err
	}
	removed := false
	for _, groupMap := range rootSeq.Content {
		if groupMap.Kind != yaml.MappingNode {
			continue
		}
		for gi := 1; gi < len(groupMap.Content); gi += 2 {
			groupSeq := groupMap.Content[gi]
			if groupSeq.Kind != yaml.SequenceNode {
				continue
			}
			kept := []*yaml.Node{}
			for _, item := range groupSeq.Content {
				match := false
				if item.Kind == yaml.MappingNode {
					for j := 0; j+1 < len(item.Content); j += 2 {
						label := item.Content[j].Value
						props := propsOf(item.Content[j+1])
						existID := ""
						if props != nil {
							existID = scalarStr(props, "id")
						}
						if existID == cardID || slugify(label) == cardID {
							match = true
							break
						}
					}
				}
				if match {
					removed = true
					continue
				}
				kept = append(kept, item)
			}
			groupSeq.Content = kept
		}
	}
	if removed {
		if err := writeDocNode(path, doc); err != nil {
			return nil, err
		}
		if kind == KindServices {
			s.invalidateServices()
		}
	}
	return map[string]any{"ok": true, "id": cardID, "removed": removed}, nil
}

func asMapFromYAML(m *yaml.Node, key string) map[string]any {
	idx := findYAMLKey(m, key)
	if idx < 0 {
		return nil
	}
	var out map[string]any
	if err := m.Content[idx+1].Decode(&out); err != nil {
		return nil
	}
	return out
}
