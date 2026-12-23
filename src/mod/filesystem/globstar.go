package filesystem

import (
	"context"
	"path"
	"path/filepath"
	"strings"

	"imuslab.com/arozos/mod/filesystem/arozfs"
)

// Globstar: patterns with **, which stands for any number of folders, also
// none. user:/Music/**/*.mp3 finds the MP3 files in Music and in every folder
// below it. The Glob function of the drives knows * and ? only.

// SplitGlobstar cuts a virtual path pattern in front of its first **. base is
// the folder to search (it may have other wildcards), pattern what is below
// it. ok is false for a pattern without **.
func SplitGlobstar(vpattern string) (base string, pattern []string, ok bool) {
	elements := strings.Split(arozfs.Clean(vpattern), "/")
	for i, element := range elements {
		if element != "**" {
			continue
		}
		base = strings.Join(elements[:i], "/")
		if i == 1 {
			base += "/" //the root of a drive, user:/
		}
		return base, elements[i:], true
	}
	return "", nil, false
}

// GlobBelow lists what is below the folder root (a real path) and matches
// pattern, which has one element per folder level. Hidden files and folders
// (starting with a dot) are left out and links to folders are not followed.
// Folders that cannot be read are skipped, except root itself.
func GlobBelow(ctx context.Context, fsa FileSystemAbstraction, root string, pattern []string) ([]string, error) {
	for _, element := range pattern {
		if _, err := path.Match(element, ""); err != nil {
			return nil, err
		}
	}

	results := []string{}
	//open[i] tells that pattern[i] is the next element to match
	var search func(dir string, open []bool) error
	search = func(dir string, open []bool) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := fsa.ReadDir(dir)
		if err != nil {
			if dir == root {
				return err
			}
			return nil
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			next, matched := globStep(pattern, open, entry.Name())
			entryPath := filepath.ToSlash(filepath.Join(dir, entry.Name()))
			if matched {
				results = append(results, entryPath)
			}
			if next != nil && entry.IsDir() {
				if err := search(entryPath, next); err != nil {
					return err
				}
			}
		}
		return nil
	}

	start := make([]bool, len(pattern))
	if !openElement(pattern, start, 0) {
		return results, nil
	}
	return results, search(root, start)
}

// openElement marks pattern[i] as the next one to match. A ** may also stand
// for no folder at all, so what follows it is next as well.
func openElement(pattern []string, open []bool, i int) bool {
	if i >= len(pattern) {
		return false
	}
	open[i] = true
	for pattern[i] == "**" && i+1 < len(pattern) {
		i++
		open[i] = true
	}
	return true
}

// globStep matches one name. next is what can match below it, nil when
// nothing can; matched tells that the pattern ends here.
func globStep(pattern []string, open []bool, name string) (next []bool, matched bool) {
	following := make([]bool, len(pattern))
	more := false
	for i, element := range pattern {
		if !open[i] {
			continue
		}
		if element == "**" {
			more = openElement(pattern, following, i) || more
			matched = matched || i == len(pattern)-1
			continue
		}
		//A name with brackets also matches itself
		if ok, _ := path.Match(element, name); ok || element == name {
			more = openElement(pattern, following, i+1) || more
			matched = matched || i == len(pattern)-1
		}
	}
	if !more {
		return nil, matched
	}
	return following, matched
}
