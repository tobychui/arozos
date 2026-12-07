package agi

/*
	AGI RAR support for ziplib

	RAR archives can only be read, so there are no RAR functions of their own:
	the ziplib functions that read an archive hand a RAR file to the helpers
	below. Decoding is done by mod/filesystem/rarfile (pure Go).
*/

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"path"
	"path/filepath"
	"strings"

	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/rarfile"
)

// rarListDir returns the immediate children of dirPath inside the archive at
// rpath, folders with a trailing "/".
func rarListDir(rpath, dirPath string) ([]string, error) {
	entries, err := rarfile.List(rpath)
	if err != nil {
		return nil, err
	}

	dirPath = strings.Trim(filepath.ToSlash(dirPath), "/")
	prefix := ""
	if dirPath != "" {
		prefix = dirPath + "/"
	}

	filelist := []string{}
	seen := map[string]bool{}
	found := dirPath == ""
	for _, e := range entries {
		if e.IsDir && e.Name == dirPath {
			found = true
		}
		rel, inside := strings.CutPrefix(e.Name, prefix)
		if !inside {
			continue
		}
		found = true
		item, _, nested := strings.Cut(rel, "/")
		if nested || e.IsDir {
			item += "/"
		}
		if !seen[item] {
			seen[item] = true
			filelist = append(filelist, item)
		}
	}

	if !found {
		return nil, errors.New("Directory not found in archive: " + dirPath)
	}
	return filelist, nil
}

// rarListContentsJSON builds the same JSON tree as listZipFileContents.
func rarListContentsJSON(rpath string) (string, error) {
	entries, err := rarfile.List(rpath)
	if err != nil {
		return "", err
	}

	type Node struct {
		Name     string           `json:"name"`
		IsDir    bool             `json:"isDir"`
		Size     int64            `json:"size"`
		Children map[string]*Node `json:"children,omitempty"`
	}
	root := &Node{Name: "/", IsDir: true}

	for _, e := range entries {
		current := root
		parts := strings.Split(e.Name, "/")
		for i, part := range parts {
			if current.Children == nil {
				current.Children = map[string]*Node{}
			}
			child := current.Children[part]
			if child == nil {
				child = &Node{Name: part, IsDir: i < len(parts)-1 || e.IsDir}
				if i == len(parts)-1 {
					child.Size = e.Size
				}
				current.Children[part] = child
			}
			current = child
		}
	}

	data, err := json.Marshal(root)
	return string(data), err
}

// rarGetFileInfo returns the same JSON as getZipFileInfo.
func rarGetFileInfo(rpath string) (string, error) {
	entries, err := rarfile.List(rpath)
	if err != nil {
		return "", err
	}

	info := struct {
		FileCount             int   `json:"fileCount"`
		DirCount              int   `json:"dirCount"`
		TotalUncompressedSize int64 `json:"totalUncompressedSize"`
		TotalCompressedSize   int64 `json:"totalCompressedSize"`
	}{}
	for _, e := range entries {
		if e.IsDir {
			info.DirCount++
			continue
		}
		info.FileCount++
		info.TotalUncompressedSize += e.Size
		info.TotalCompressedSize += e.PackedSize
	}

	data, err := json.Marshal(info)
	return string(data), err
}

// rarReadFile calls fn with the content of one file of the archive.
func rarReadFile(rpath, name string, fn func(content io.Reader) error) error {
	want := strings.TrimPrefix(filepath.ToSlash(name), "/")
	found := false
	err := rarfile.Walk(rpath, func(e rarfile.Entry, content io.Reader) error {
		if e.IsDir || e.Name != want {
			return nil
		}
		found = true
		if e.Encrypted {
			return rarfile.ErrEncrypted
		}
		if err := fn(content); err != nil {
			return err
		}
		return fs.SkipAll
	})
	if err == nil && !found {
		err = errors.New("File not found in archive: " + name)
	}
	return err
}

// rarExtraction says what rarExtract writes and where.
type rarExtraction struct {
	destFsh   *filesystem.FileSystemHandler
	destRpath string
	overwrite bool                     // false: stop at a file that already exists
	outName   func(name string) string // path below destRpath for an entry, "" to leave it out
	written   func(rpath string)       // called for every file written
}

// rarExtract writes the entries of the archive at srcRpath to a folder.
func rarExtract(srcRpath string, x rarExtraction) error {
	fsa := x.destFsh.FileSystemAbstraction
	if err := fsa.MkdirAll(x.destRpath, 0755); err != nil {
		return err
	}
	return rarfile.Walk(srcRpath, func(e rarfile.Entry, content io.Reader) error {
		rel := e.Name
		if x.outName != nil {
			rel = x.outName(e.Name)
		}
		if rel == "" {
			return nil
		}
		out, ok := ziplibEntryPath(x.destRpath, rel)
		if !ok {
			return nil
		}
		if e.IsDir {
			return fsa.MkdirAll(out, 0755)
		}
		// Checked before anything is created, so an existing file survives
		if e.Encrypted {
			return rarfile.ErrEncrypted
		}
		if !x.overwrite && fsa.FileExists(out) {
			return errors.New("file already exists: " + path.Clean(rel))
		}
		if err := fsa.MkdirAll(filepath.Dir(out), 0755); err != nil {
			return err
		}
		if err := fsa.WriteStream(out, content, 0755); err != nil {
			fsa.Remove(out) // do not leave half a file behind
			return err
		}
		if x.written != nil {
			x.written(out)
		}
		return nil
	})
}
