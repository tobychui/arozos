package ldapserver

import (
	"sort"
	"strconv"
	"strings"
)

/*
	entry.go

	Entries and the tree of them that a search looks through. Values are
	prepared for comparing once, when the tree is built.
*/

// Attribute is a name with its values. Operational ones are only sent when a
// client asks for them.
type Attribute struct {
	Name        string
	Values      []string
	Operational bool
}

// Entry is one object of the directory
type Entry struct {
	Name       DN
	Attributes []Attribute

	dn    string
	key   string
	depth int
	index map[string]*preparedAttribute
}

type preparedAttribute struct {
	kind   syntax
	values []string //As compared, see prepare
}

// prepare brings a value into the form it is compared in
func prepare(kind syntax, value string) (string, bool) {
	switch kind {
	case syntaxExact:
		return value, true
	case syntaxInteger:
		n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
		if err != nil {
			return "", false
		}
		return strconv.FormatInt(n, 10), true
	case syntaxName:
		dn, err := ParseDN(value)
		if err != nil {
			return "", false
		}
		return dn.Key(), true
	}
	return fold(value), true
}

// build prepares an entry once. An entry that is part of a tree already may
// be put into another one, but must not be changed any more.
func (e *Entry) build() {
	if e.index != nil {
		return
	}
	e.dn = e.Name.String()
	e.key = e.Name.Key()
	e.depth = len(e.Name)
	e.index = map[string]*preparedAttribute{}
	for _, attribute := range e.Attributes {
		kind := syntaxText
		if known := lookupAttribute(attribute.Name); known != nil {
			kind = known.syntax
		}
		prepared := &preparedAttribute{kind: kind, values: make([]string, 0, len(attribute.Values))}
		for _, value := range attribute.Values {
			if comparable, ok := prepare(kind, value); ok {
				prepared.values = append(prepared.values, comparable)
			}
		}
		e.index[canonical(attribute.Name)] = prepared
	}
}

func (e *Entry) before(depth int, key string) bool {
	if e.depth != depth {
		return e.depth < depth
	}
	return e.key < key
}

// Tree is a set of entries, parents before their children
type Tree struct {
	entries []*Entry
	byKey   map[string]*Entry
}

// NewTree builds a tree. Of entries with the same name only the first counts.
func NewTree(entries []*Entry) *Tree {
	t := &Tree{byKey: map[string]*Entry{}}
	for _, entry := range entries {
		entry.build()
		if t.byKey[entry.key] == nil {
			t.byKey[entry.key] = entry
			t.entries = append(t.entries, entry)
		}
	}
	sort.SliceStable(t.entries, func(i, j int) bool {
		return t.entries[i].before(t.entries[j].depth, t.entries[j].key)
	})
	return t
}

// Len is the number of entries
func (t *Tree) Len() int { return len(t.entries) }

// after returns the position behind an entry, which may be gone by now
func (t *Tree) after(depth int, key string) int {
	return sort.Search(len(t.entries), func(i int) bool {
		e := t.entries[i]
		return !e.before(depth, key) && !(e.depth == depth && e.key == key)
	})
}

// With returns a tree that holds one more entry. The entries are shared, the
// tree itself stays as it was.
func (t *Tree) With(extra *Entry) *Tree {
	extra.build()
	if t.byKey[extra.key] != nil {
		return t
	}
	at := t.after(extra.depth, extra.key)
	entries := make([]*Entry, 0, len(t.entries)+1)
	entries = append(append(append(entries, t.entries[:at]...), extra), t.entries[at:]...)
	byKey := make(map[string]*Entry, len(t.byKey)+1)
	for key, e := range t.byKey {
		byKey[key] = e
	}
	byKey[extra.key] = extra
	return &Tree{entries: entries, byKey: byKey}
}
