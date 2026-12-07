package agi

/*
	Safe extraction for ziplib

	The name of an archive entry is untrusted, so nothing here joins it to a
	folder without arozfs.ArchiveEntryPath. The Unarchive methods of the
	archiver library are not used: their path check is a string prefix test,
	which "../<destination name>-other/x" passes, and they create whatever
	symbolic and hard links an archive asks for. ziplibUnarchive walks the
	archive instead and creates folders and regular files, nothing else.
*/

import (
	"archive/tar"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"

	"github.com/klauspost/compress/zip" // the zip headers archiver hands out
	"github.com/mholt/archiver/v3"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/user"
)

// ziplibEntryPath is arozfs.ArchiveEntryPath, logging the entries it refuses.
func ziplibEntryPath(destRpath, name string) (string, bool) {
	out, ok := arozfs.ArchiveEntryPath(destRpath, name)
	switch {
	case ok, name == "", name == ".", name == "./": // "./" is the root of a tarball
	default:
		logger.PrintAndLog("Agi", "Skipped an archive entry with an unsafe name: "+strconv.Quote(name), nil)
	}
	return out, ok
}

// ziplibOwner returns the function that gives an extracted file to u.
func ziplibOwner(destFsh *filesystem.FileSystemHandler, u *user.User) func(rpath string) {
	return func(rpath string) {
		if vp, err := static.RealpathToVirtualpath(destFsh, rpath, u); err == nil {
			u.SetOwnerOfFile(destFsh, vp)
		}
	}
}

// ziplibUnarchive extracts a zip or tar based archive into destRpath. It stops
// at a file that already exists. A symbolic link is left out; a hard link to a
// file extracted before it becomes a copy of that file. written is called for
// every file extracted.
func ziplibUnarchive(format interface{}, srcRpath string, destFsh *filesystem.FileSystemHandler, destRpath string, written func(rpath string)) error {
	walker, ok := format.(archiver.Walker)
	if !ok {
		return errors.New("format does not support extraction")
	}
	fsa := destFsh.FileSystemAbstraction
	if err := fsa.MkdirAll(destRpath, 0755); err != nil {
		return err
	}

	extracted := map[string]bool{}
	write := func(name, out string, content io.Reader, mode os.FileMode) error {
		if fsa.FileExists(out) {
			return errors.New("file already exists: " + name)
		}
		if err := fsa.MkdirAll(filepath.Dir(out), 0755); err != nil {
			return err
		}
		// Permission bits only: no setuid, setgid or sticky from an archive
		if err := fsa.WriteStream(out, content, mode.Perm()|0600); err != nil {
			fsa.Remove(out) // do not leave half a file behind
			return err
		}
		extracted[out] = true
		written(out)
		return nil
	}

	return walker.Walk(srcRpath, func(f archiver.File) error {
		var name, hardLinkTo string
		var isDir, isFile bool
		switch header := f.Header.(type) {
		case zip.FileHeader:
			name, isDir, isFile = header.Name, f.IsDir(), f.Mode().IsRegular()
		case *tar.Header:
			name = header.Name
			isDir = header.Typeflag == tar.TypeDir
			isFile = header.Typeflag == tar.TypeReg || header.Typeflag == tar.TypeGNUSparse
			if header.Typeflag == tar.TypeLink {
				hardLinkTo = header.Linkname
			}
		default:
			return errors.New("format does not support extraction")
		}

		out, ok := ziplibEntryPath(destRpath, name)
		switch {
		case !ok:
			return nil
		case isDir:
			return fsa.MkdirAll(out, 0755)
		case isFile:
			return write(name, out, f, f.Mode())
		}

		if source, ok := arozfs.ArchiveEntryPath(destRpath, hardLinkTo); ok && extracted[source] {
			content, err := fsa.ReadStream(source)
			if err != nil {
				return err
			}
			defer content.Close()
			return write(name, out, content, f.Mode())
		}
		logger.PrintAndLog("Agi", "Skipped a link or special file in an archive: "+strconv.Quote(name), nil)
		return nil
	})
}
