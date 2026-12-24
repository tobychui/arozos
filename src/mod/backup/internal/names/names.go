// Package names holds the path rules shared by backends and sources.
//
// Every path that crosses a package boundary in arozbackup is a relative,
// slash-separated name such as "photos/2026/a.jpg". The rules here make sure
// such a name can never point outside the root it is resolved against.
package names

import (
	"errors"
	"strings"
	"unicode/utf8"
)

// ErrInvalid is returned for a name that breaks the rules below.
var ErrInvalid = errors.New("invalid name")

// Valid reports whether name is a valid, non-empty name: relative, slash
// separated, valid UTF-8, without empty, "." or ".." elements and without NUL
// bytes or backslashes. Backslashes are separators on Windows, on SMB shares
// and in some protocols; names that have one on disk go through Escape.
func Valid(name string) error {
	if name == "" {
		return ErrInvalid
	}
	return check(name)
}

// ValidDir is like Valid but also accepts "", meaning the root.
func ValidDir(dir string) error {
	if dir == "" {
		return nil
	}
	return check(dir)
}

func check(name string) error {
	if strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") {
		return ErrInvalid
	}
	if strings.IndexByte(name, 0) >= 0 || strings.IndexByte(name, '\\') >= 0 {
		return ErrInvalid
	}
	if !utf8.ValidString(name) {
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
	if err := Valid(dir); err != nil {
		return "", err
	}
	return dir, nil
}
