package arozfs

import (
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strings"
)

/*
	Archive entry names

	The name of an entry in a zip, tar, 7z or rar file is whatever the maker of
	the archive typed, so it must never be joined to a path as it is. Everything
	that extracts an archive goes through ArchiveEntryPath.
*/

// CleanArchiveName turns the name of an archive entry into a relative, slash
// separated path. Both kinds of slash separate, and leading ones are dropped.
// It returns "" for a name that must not be extracted: one with a ".." element
// (or one Windows reads as such, like ".. ") or a NUL byte, and one that names
// nothing at all.
func CleanArchiveName(name string) string {
	var parts []string
	for _, part := range strings.FieldsFunc(name, func(r rune) bool { return r == '/' || r == '\\' }) {
		switch {
		case part == ".":
		case strings.TrimRight(part, " .") == "" || strings.ContainsRune(part, 0):
			return ""
		default:
			parts = append(parts, part)
		}
	}
	return strings.Join(parts, "/")
}

// ArchiveEntryPath returns where the archive entry called name goes below dest.
// ok is false for an entry to skip: one CleanArchiveName refuses, or one the
// host cannot take as a file name, such as "NUL" or "a:b" on Windows.
func ArchiveEntryPath(dest, name string) (target string, ok bool) {
	rel := filepath.FromSlash(CleanArchiveName(name))
	if rel == "" || !filepath.IsLocal(rel) {
		return "", false
	}
	return filepath.Join(dest, rel), true
}

// ErrDuplicateArchiveEntry is returned for a path that is already taken inside
// the archive being written.
var ErrDuplicateArchiveEntry = errors.New("two items would be at the same path in the archive")

// ArchiveNames records the paths taken inside an archive that is being written,
// so that two sources cannot claim the same one. Names are slash separated, and
// the zero value is ready to use.
type ArchiveNames struct {
	isFolder map[string]bool // every path taken, true for a folder
}

// AddFile takes name for a file. It fails when a file or folder already has the
// name, or a file stands where one of its folders goes.
func (a *ArchiveNames) AddFile(name string) error {
	name = strings.Trim(name, "/")
	if _, taken := a.isFolder[name]; taken {
		return fmt.Errorf("%w: %s", ErrDuplicateArchiveEntry, name)
	}
	if err := a.AddFolder(path.Dir(name)); err != nil {
		return err
	}
	a.isFolder[name] = false
	return nil
}

// AddFolder takes name, and the folders above it, for folders. Folders can be
// shared; it only fails where a file already is.
func (a *ArchiveNames) AddFolder(name string) error {
	if a.isFolder == nil {
		a.isFolder = map[string]bool{}
	}
	for name = strings.Trim(name, "/"); name != "" && name != "."; name = path.Dir(name) {
		if folder, taken := a.isFolder[name]; taken && !folder {
			return fmt.Errorf("%w: %s", ErrDuplicateArchiveEntry, name)
		}
		a.isFolder[name] = true
	}
	return nil
}
