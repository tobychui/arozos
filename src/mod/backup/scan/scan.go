// Package scan holds what every backup engine needs to go through a source:
// the order paths are visited in, and exclude patterns.
//
// Engines walk directories with their entries sorted by name and recurse into
// a directory as soon as they meet it. Compare gives that order for whole
// paths, so files written during a walk (a mirror's hash list, a snapshot's
// tree) are sorted the same way and can be merged with the next walk while
// streaming, without holding millions of paths in memory.
package scan

import (
	"fmt"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Compare orders two paths the way a sorted depth-first walk visits them:
// element by element, byte by byte, a directory before its contents. It
// returns -1, 0 or +1.
//
// This differs from plain string order: "a/b" comes before "a.txt" because
// the walk enters "a" before it reaches "a.txt", although '.' sorts before '/'.
func Compare(a, b string) int {
	for {
		ai := strings.IndexByte(a, '/')
		bi := strings.IndexByte(b, '/')
		ae, be := a, b
		if ai >= 0 {
			ae = a[:ai]
		}
		if bi >= 0 {
			be = b[:bi]
		}
		if c := strings.Compare(ae, be); c != 0 {
			return c
		}
		switch {
		case ai < 0 && bi < 0:
			return 0
		case ai < 0:
			return -1 // a is an ancestor of b
		case bi < 0:
			return 1
		}
		a, b = a[ai+1:], b[bi+1:]
	}
}

// Fold returns the form of a name that a target ignoring case compares:
// each letter mapped through upper and then lower case, which is how Go's
// simple case folding treats nearly every script. Two names with the same
// Fold are the same file on such a target. The Turkish dotless and dotted i
// stay letters of their own, as they are on every such file system: "sınıf"
// and "sinif" are two files.
func Fold(s string) string {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= utf8.RuneSelf || ('A' <= c && c <= 'Z') {
			return strings.Map(foldRune, s)
		}
	}
	return s
}

func foldRune(r rune) rune {
	if r == '\u0131' || r == '\u0130' {
		return r
	}
	return unicode.ToLower(unicode.ToUpper(r))
}

// CompareFold is Compare for a target that ignores case: elements are
// compared by their Fold. Paths that differ only in case compare equal.
func CompareFold(a, b string) int {
	return Compare(Fold(a), Fold(b))
}

// Order is how a run sorts and matches paths on one target.
type Order bool

// The orders.
const (
	Exact  Order = false // names are compared byte by byte
	Folded Order = true  // names are compared by Fold
)

// Compare compares two paths in this order.
func (o Order) Compare(a, b string) int {
	if o == Folded {
		return CompareFold(a, b)
	}
	return Compare(a, b)
}

// Key returns the form of a name or path this order compares.
func (o Order) Key(s string) string {
	if o == Folded {
		return Fold(s)
	}
	return s
}

// String returns "exact" or "folded".
func (o Order) String() string {
	if o == Folded {
		return "folded"
	}
	return "exact"
}

// Filter decides which paths a backup leaves out. The zero value and a nil
// *Filter exclude nothing.
//
// Patterns follow a subset of the .gitignore rules:
//
//	*.tmp          a name anywhere: "x.tmp", "a/b/x.tmp"
//	node_modules/  a trailing slash: directories only
//	/build         a leading slash: only at the top of the source
//	photos/raw     a slash inside: a path from the top of the source
//	**/cache       "**" stands for any number of folders
//
// "*", "?" and "[...]" work as in path.Match and never cross a "/". A
// directory that is excluded is not entered. Negation ("!") is not supported.
type Filter struct {
	rules []rule
}

type rule struct {
	raw      string
	elems    []string // the pattern split at "/"
	anchored bool     // matched from the top instead of against the name
	dirOnly  bool
}

// NewFilter parses exclude patterns. Empty lines and lines starting with "#"
// are ignored.
func NewFilter(patterns []string) (*Filter, error) {
	f := &Filter{}
	for _, raw := range patterns {
		p := strings.TrimRight(raw, " \t\r\n")
		if p == "" || strings.HasPrefix(p, "#") {
			continue
		}
		if strings.HasPrefix(p, "!") {
			return nil, fmt.Errorf("exclude pattern %q: negation is not supported", raw)
		}
		r := rule{raw: raw}
		if strings.HasSuffix(p, "/") {
			r.dirOnly = true
			p = strings.TrimRight(p, "/")
		}
		if strings.HasPrefix(p, "/") {
			r.anchored = true
			p = strings.TrimLeft(p, "/")
		}
		if strings.Contains(p, "/") {
			r.anchored = true
		}
		if p == "" {
			return nil, fmt.Errorf("exclude pattern %q matches nothing", raw)
		}
		r.elems = strings.Split(p, "/")
		stars := 0
		for _, e := range r.elems {
			if e == "" {
				return nil, fmt.Errorf("exclude pattern %q has an empty folder name", raw)
			}
			if e == "**" {
				stars++
				continue
			}
			if strings.Contains(e, "**") {
				return nil, fmt.Errorf("exclude pattern %q: \"**\" must be a whole folder name", raw)
			}
			if _, err := path.Match(e, ""); err != nil {
				return nil, fmt.Errorf("exclude pattern %q: %v", raw, err)
			}
		}
		if stars > 4 {
			return nil, fmt.Errorf("exclude pattern %q has too many \"**\"", raw)
		}
		f.rules = append(f.rules, r)
	}
	return f, nil
}

// Patterns returns the patterns in use.
func (f *Filter) Patterns() []string {
	if f == nil {
		return nil
	}
	out := make([]string, len(f.rules))
	for i, r := range f.rules {
		out[i] = r.raw
	}
	return out
}

// Excluded reports whether p (relative, slash-separated) is left out.
func (f *Filter) Excluded(p string, isDir bool) bool {
	if f == nil {
		return false
	}
	var elems []string
	for _, r := range f.rules {
		if r.dirOnly && !isDir {
			continue
		}
		if !r.anchored {
			if ok, _ := path.Match(r.elems[0], path.Base(p)); ok || r.elems[0] == "**" {
				return true
			}
			continue
		}
		if elems == nil {
			elems = strings.Split(p, "/")
		}
		if matchElems(r.elems, elems) {
			return true
		}
	}
	return false
}

// Covers reports whether a walk leaves out the file p, because of its own
// name or a folder above it.
func (f *Filter) Covers(p string) bool {
	if f == nil || len(f.rules) == 0 {
		return false
	}
	for i := range len(p) {
		if p[i] == '/' && f.Excluded(p[:i], true) {
			return true
		}
	}
	return f.Excluded(p, false)
}

func matchElems(pat, name []string) bool {
	for len(pat) > 0 {
		if pat[0] == "**" {
			pat = pat[1:]
			if len(pat) == 0 {
				return true
			}
			for i := 0; i <= len(name); i++ {
				if matchElems(pat, name[i:]) {
					return true
				}
			}
			return false
		}
		if len(name) == 0 {
			return false
		}
		if ok, _ := path.Match(pat[0], name[0]); !ok {
			return false
		}
		pat, name = pat[1:], name[1:]
	}
	return len(name) == 0
}
