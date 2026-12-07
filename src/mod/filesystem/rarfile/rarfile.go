/*
Package rarfile reads RAR archives (RAR 1.5 to 5, solid and multi-part) with
github.com/nwaples/rardecode/v2 (BSD-2-Clause), a pure Go decoder.

It differs from the decoder in two ways. Entry names are cleaned: a name that
would climb out of the folder it is extracted to is dropped, and so are
symbolic and hard links. Errors never carry paths of the host.

Password protected archives are not supported.
*/
package rarfile

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nwaples/rardecode/v2"
	"imuslab.com/arozos/mod/filesystem/arozfs"
)

var (
	ErrEncrypted      = errors.New("password protected RAR archives are not supported")
	ErrNotRar         = errors.New("not a RAR archive")
	ErrNotFirstVolume = errors.New("this is not the first part of a multi-part RAR archive, open the first part instead")
)

// signature starts every RAR archive, of all format versions.
var signature = []byte("Rar!\x1a\x07")

// Entry is a file or folder stored in an archive.
type Entry struct {
	Name       string // relative path with "/" separators, no leading or trailing "/"
	IsDir      bool
	Encrypted  bool
	Size       int64 // unpacked size, 0 for folders
	PackedSize int64 // of a file split over several parts, its first piece only
	Modified   time.Time
}

// Is reports whether file is a RAR archive, by its extension or its signature.
func Is(file string) bool {
	if strings.EqualFold(filepath.Ext(file), ".rar") {
		return true
	}
	f, err := os.Open(file)
	if err != nil {
		return false
	}
	defer f.Close()
	head := make([]byte, len(signature))
	_, err = io.ReadFull(f, head)
	return err == nil && bytes.Equal(head, signature)
}

// List returns the entries of an archive without unpacking any of them. For a
// multi-part archive, file is the first part.
func List(file string) (entries []Entry, err error) {
	defer recoverDecoder(&err)
	files, err := rardecode.List(file, options()...)
	if err != nil {
		return nil, translate(err)
	}
	for _, f := range files {
		if e, ok := entryOf(&f.FileHeader); ok {
			entries = append(entries, e)
		}
	}
	return entries, nil
}

// Walk reads an archive in order and calls fn for every entry. content is the
// unpacked data of a file and is only valid during the call; fn does not need
// to read it. Returning fs.SkipAll stops the walk without an error, any other
// error stops it and is returned.
//
// Reading in order is what makes solid archives work, where a file can only be
// unpacked after all the files before it.
func Walk(file string, fn func(e Entry, content io.Reader) error) error {
	r, err := open(file)
	if err != nil {
		return err
	}
	defer r.Close()
	for {
		header, err := next(r)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		e, ok := entryOf(header)
		if !ok {
			continue
		}
		if err := fn(e, &contentReader{r: r}); err != nil {
			if errors.Is(err, fs.SkipAll) {
				return nil
			}
			return err
		}
	}
}

func open(file string) (r *rardecode.ReadCloser, err error) {
	defer recoverDecoder(&err)
	r, err = rardecode.OpenReader(file, options()...)
	if err != nil {
		return nil, translate(err)
	}
	return r, nil
}

func next(r *rardecode.ReadCloser) (header *rardecode.FileHeader, err error) {
	defer recoverDecoder(&err)
	header, err = r.Next()
	return header, translate(err)
}

type contentReader struct {
	r io.Reader
}

func (c *contentReader) Read(p []byte) (n int, err error) {
	defer recoverDecoder(&err)
	n, err = c.r.Read(p)
	return n, translate(err)
}

// options caps the memory an archive can make the decoder allocate for its
// dictionary. WinRAR uses 32 MB unless told otherwise.
func options() []rardecode.Option {
	limit := int64(1 << 30)
	if strconv.IntSize == 32 {
		limit = 256 << 20
	}
	return []rardecode.Option{rardecode.MaxDictionarySize(limit)}
}

// recoverDecoder turns a panic of the decoder, which parses untrusted data,
// into an error.
func recoverDecoder(err *error) {
	if p := recover(); p != nil {
		*err = fmt.Errorf("damaged RAR archive: %v", p)
	}
}

func translate(err error) error {
	var pathErr *fs.PathError
	switch {
	case err == nil || err == io.EOF:
		return err
	case errors.Is(err, rardecode.ErrArchiveEncrypted),
		errors.Is(err, rardecode.ErrArchivedFileEncrypted),
		errors.Is(err, rardecode.ErrBadPassword):
		return ErrEncrypted
	case errors.Is(err, rardecode.ErrNoSig):
		return ErrNotRar
	case errors.Is(err, rardecode.ErrBadVolumeNumber):
		return ErrNotFirstVolume
	case errors.As(err, &pathErr):
		// Keep the file name only; the rest is where it sits on the host.
		// This is also how a missing part of a multi-part archive shows.
		return fmt.Errorf("%s %s: %w", pathErr.Op, filepath.Base(pathErr.Path), pathErr.Err)
	}
	return err
}

func entryOf(h *rardecode.FileHeader) (Entry, bool) {
	if h.LinkType != rardecode.LinkTypeNone || h.Mode()&fs.ModeSymlink != 0 {
		return Entry{}, false
	}
	name := arozfs.CleanArchiveName(h.Name)
	if name == "" {
		return Entry{}, false
	}
	e := Entry{
		Name:       name,
		IsDir:      h.IsDir,
		Encrypted:  h.Encrypted,
		PackedSize: h.PackedSize,
		Modified:   h.ModificationTime,
	}
	if !h.IsDir && !h.UnKnownSize && h.UnPackedSize > 0 {
		e.Size = h.UnPackedSize
	}
	return e, true
}
