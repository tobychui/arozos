package appstore

import (
	"sort"
	"strings"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
)

/*
	text.go

	Values of a store's YAML files, read leniently: stores are written by many
	people, so a title may be one string or one per language, language codes
	come as en_US or en_us, and a version may be an unquoted number. A value of
	an unexpected kind is left empty instead of failing the whole app.
*/

const (
	maxTextLanguages = 100   //Languages kept of one text
	maxTextLength    = 20000 //Characters kept of one text
	maxListItems     = 100   //Items kept of one list
)

// Text is a text in several languages, keyed by lower case codes like zh_tw
type Text map[string]string

// languageKey turns zh-TW, zh_TW or zh_tw into zh_tw
func languageKey(code string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(code)), "-", "_")
}

// In returns the text in the language an ArozOS page uses, else in the closest
// one: another variant of the language, then English, then whatever there is
func (t Text) In(lang string) string {
	if len(t) == 0 {
		return ""
	}
	lang = languageKey(lang)
	base, _, _ := strings.Cut(lang, "_")

	wanted := []string{lang}
	switch lang {
	case "zh_hk", "zh_mo":
		wanted = append(wanted, "zh_tw") //Both are written in traditional Chinese
	case "zh", "zh_sg":
		wanted = append(wanted, "zh_cn")
	}
	for _, key := range wanted {
		if s := t[key]; s != "" {
			return s
		}
	}

	keys := make([]string, 0, len(t))
	for key := range t {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	firstOf := func(base string) string {
		if base == "" {
			return ""
		}
		for _, key := range keys {
			if (key == base || strings.HasPrefix(key, base+"_")) && t[key] != "" {
				return t[key]
			}
		}
		return ""
	}
	if s := firstOf(base); s != "" {
		return s
	}
	if s := t["en_us"]; s != "" {
		return s
	}
	if s := firstOf("en"); s != "" {
		return s
	}
	for _, key := range keys {
		if t[key] != "" {
			return t[key]
		}
	}
	return ""
}

// UnmarshalYAML reads one string or a map of language codes
func (t *Text) UnmarshalYAML(node *yaml.Node) error {
	*t = nil
	node = resolveAlias(node)
	switch node.Kind {
	case yaml.ScalarNode:
		if s := scalarValue(node); s != "" {
			*t = Text{"en_us": s}
		}
	case yaml.MappingNode:
		result := Text{}
		for i := 0; i+1 < len(node.Content) && len(result) < maxTextLanguages; i += 2 {
			key := languageKey(resolveAlias(node.Content[i]).Value)
			if s := scalarValue(resolveAlias(node.Content[i+1])); s != "" && key != "" {
				result[key] = s
			}
		}
		if len(result) > 0 {
			*t = result
		}
	}
	return nil
}

// scalar is a single value as it was written, so that version: 1.10 stays 1.10
type scalar string

// UnmarshalYAML keeps the text of a single value and ignores anything else
func (s *scalar) UnmarshalYAML(node *yaml.Node) error {
	*s = scalar(scalarValue(resolveAlias(node)))
	return nil
}

// scalarList is a list of single values; one value counts as a list of one
type scalarList []string

// UnmarshalYAML reads a list or a single value and skips nested items
func (l *scalarList) UnmarshalYAML(node *yaml.Node) error {
	*l = nil
	node = resolveAlias(node)
	switch node.Kind {
	case yaml.ScalarNode:
		if s := scalarValue(node); s != "" {
			*l = scalarList{s}
		}
	case yaml.SequenceNode:
		for _, item := range node.Content {
			if s := scalarValue(resolveAlias(item)); s != "" && len(*l) < maxListItems {
				*l = append(*l, s)
			}
		}
	}
	return nil
}

// resolveAlias follows a YAML alias to the node it stands for
func resolveAlias(node *yaml.Node) *yaml.Node {
	if node.Kind == yaml.AliasNode && node.Alias != nil {
		return node.Alias
	}
	return node
}

// scalarValue returns the trimmed text of a single value, "" for null and for
// lists and maps
func scalarValue(node *yaml.Node) string {
	if node.Kind != yaml.ScalarNode || node.ShortTag() == "!!null" {
		return ""
	}
	return clip(strings.TrimSpace(node.Value), maxTextLength)
}

// clip shortens s to at most n characters
func clip(s string, n int) string {
	if len(s) <= n || utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}
