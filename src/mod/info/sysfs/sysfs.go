// Package sysfs reads the small text files the Linux kernel offers below
// /proc and /sys. Readers take a Tree instead of real paths, so they build on
// every platform and their tests run on every platform with a Map.
package sysfs

import (
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// Tree is a directory tree. Paths are relative to its root, use forward
// slashes and may lead through symbolic links, e.g. sys/class/net/eth0/device.
type Tree interface {
	//Bytes returns the content of a file, nil when it cannot be read
	Bytes(name string) []byte
	//List returns the sorted names in a directory, nil when it cannot be read
	List(name string) []string
	//Real returns the path with every symbolic link resolved, "" when there
	//is nothing at it
	Real(name string) string
}

// maxFile is the most that is read of one file; the device name databases
// are the biggest, with about 3 MiB
const maxFile = 8 << 20

// Dir is the tree below a directory of the host
type Dir string

// Host is the file system of the host
func Host() Tree {
	return Dir(string(filepath.Separator))
}

func (d Dir) full(name string) string {
	return filepath.Join(string(d), filepath.FromSlash(name))
}

func (d Dir) Bytes(name string) []byte {
	f, err := os.Open(d.full(name))
	if err != nil {
		return nil
	}
	defer f.Close()
	//The size of these files is not known before they are read, and a driver
	//may fail in the middle: what came before the error still counts
	out, chunk := []byte{}, make([]byte, 4096)
	for len(out) < maxFile {
		n, err := f.Read(chunk)
		out = append(out, chunk[:n]...)
		if err != nil || n == 0 {
			break
		}
	}
	return out
}

func (d Dir) List(name string) []string {
	f, err := os.Open(d.full(name))
	if err != nil {
		return nil
	}
	defer f.Close()
	names, _ := f.Readdirnames(-1)
	sort.Strings(names)
	return names
}

func (d Dir) Real(name string) string {
	real, err := filepath.EvalSymlinks(d.full(name))
	if err != nil {
		return ""
	}
	rel, err := filepath.Rel(string(d), real)
	if err != nil {
		return ""
	}
	return filepath.ToSlash(rel)
}

// Text returns the content of a file without surrounding white space
func Text(t Tree, name string) string {
	return strings.TrimSpace(strings.TrimRight(string(t.Bytes(name)), "\x00"))
}

// Uint returns the number in a file, which may be written as 0x...
func Uint(t Tree, name string) (uint64, bool) {
	v, err := strconv.ParseUint(Text(t, name), 0, 64)
	return v, err == nil
}

// Exists tells if there is something at a path
func Exists(t Tree, name string) bool {
	return t.Real(name) != ""
}

// linkMark starts the content of a Map entry that is a symbolic link
const linkMark = "-> "

// Map is a tree in memory for tests: path to content. Content written as
// "-> target" is a symbolic link, whose target is relative to the folder of
// the link, or to the root when it starts with a slash.
type Map map[string]string

// resolve follows the links of a path; ok is false when nothing is there
func (m Map) resolve(name string) (string, bool) {
	rest := strings.Split(path.Clean("/" + name)[1:], "/")
	at := ""
	for hops := 0; len(rest) > 0; {
		next := path.Join(at, rest[0])
		rest = rest[1:]
		content, isFile := m[next]
		if target, isLink := strings.CutPrefix(content, linkMark); isFile && isLink {
			if hops++; hops > 40 {
				return "", false
			}
			if !strings.HasPrefix(target, "/") {
				target = path.Join("/", at, target)
			}
			rest = append(strings.Split(path.Clean(target)[1:], "/"), rest...)
			at = ""
			continue
		}
		if !isFile && !m.isDir(next) {
			return "", false
		}
		at = next
	}
	return at, true
}

func (m Map) isDir(name string) bool {
	if name == "" {
		return true
	}
	for k := range m {
		if strings.HasPrefix(k, name+"/") {
			return true
		}
	}
	return false
}

func (m Map) Bytes(name string) []byte {
	at, ok := m.resolve(name)
	if !ok {
		return nil
	}
	content, ok := m[at]
	if !ok {
		return nil
	}
	return []byte(content)
}

func (m Map) List(name string) []string {
	at, ok := m.resolve(name)
	if !ok {
		return nil
	}
	if at != "" {
		at += "/"
	}
	seen, out := map[string]bool{}, []string(nil)
	for k := range m {
		if rest, ok := strings.CutPrefix(k, at); ok && rest != "" {
			first, _, _ := strings.Cut(rest, "/")
			if !seen[first] {
				seen[first] = true
				out = append(out, first)
			}
		}
	}
	sort.Strings(out)
	return out
}

func (m Map) Real(name string) string {
	at, ok := m.resolve(name)
	if !ok {
		return ""
	}
	return at
}
