// Package names holds the path rules shared by backends and sources.
//
// Every path that crosses a package boundary in arozbackup is a relative,
// slash-separated name such as "photos/2026/a.jpg". The rules here make sure
// such a name can never point outside the root it is resolved against.
package names

import (
	"errors"
	"strings"
)

// ErrInvalid is returned for a name that breaks the rules below.
var ErrInvalid = errors.New("invalid name")

// Rules picks which characters a name may contain besides the universal ones.
type Rules struct {
	// AllowBackslash accepts '\' inside an element. Backends never do: on
	// Windows, SMB and in most remote protocols it is a separator. Sources on
	// Unix do, because a file there may really have a backslash in its name.
	AllowBackslash bool
}

// Strict is the rule set backends use.
var Strict = Rules{}

// Valid reports whether name is a valid, non-empty name: relative, slash
// separated, without empty, "." or ".." elements and without NUL bytes.
func (r Rules) Valid(name string) error {
	if name == "" {
		return ErrInvalid
	}
	return r.check(name)
}

// ValidDir is like Valid but also accepts "", meaning the root.
func (r Rules) ValidDir(dir string) error {
	if dir == "" {
		return nil
	}
	return r.check(dir)
}

func (r Rules) check(name string) error {
	if strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") {
		return ErrInvalid
	}
	if strings.IndexByte(name, 0) >= 0 {
		return ErrInvalid
	}
	if !r.AllowBackslash && strings.IndexByte(name, '\\') >= 0 {
		return ErrInvalid
	}
	for _, elem := range strings.Split(name, "/") {
		switch elem {
		case "", ".", "..":
			return ErrInvalid
		}
	}
	return nil
}

// ListDir returns the deepest directory that every name starting with prefix
// lies in: "data/ab" gives "data", "data/ab/" gives "data/ab", "a" gives "".
// It also checks that this directory part is valid.
func ListDir(prefix string) (string, error) {
	if strings.IndexByte(prefix, 0) >= 0 || strings.IndexByte(prefix, '\\') >= 0 {
		return "", ErrInvalid
	}
	i := strings.LastIndexByte(prefix, '/')
	if i < 0 {
		return "", nil
	}
	dir := prefix[:i]
	if err := Strict.Valid(dir); err != nil {
		return "", err
	}
	return dir, nil
}
