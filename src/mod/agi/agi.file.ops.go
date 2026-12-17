package agi

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	user "imuslab.com/arozos/mod/user"
)

/*
	File operations of filelib

	copy, rename, readRange, appendFile and the checksums. They work on real
	paths of a file system handler and keep the storage quota of the user's
	own drive up to date; the permission checks and the translation of
	virtual paths happen in agi.file.go.
*/

// maxReadRange is the most readRange returns in one call, so a script that
// forgets the length cannot pull a whole disk image into memory
const maxReadRange = 64 << 20

var (
	errDestExists   = errors.New("destination already exists")
	errSameFile     = errors.New("source and destination are the same")
	errIntoItself   = errors.New("cannot copy or move a folder into itself")
	errNoDestFolder = errors.New("destination folder does not exist")
)

// cleanRpath gives a real path one spelling, forward slashes and no trailing slash
func cleanRpath(p string) string {
	return path.Clean(filepath.ToSlash(p))
}

// quotaCounts reports whether files on fsh count toward the user's storage quota
func quotaCounts(u *user.User, fsh *filesystem.FileSystemHandler) bool {
	return u != nil && u.StorageQuota != nil && fsh.Hierarchy == "user"
}

// isDriveRoot reports whether a virtual path names the root of its drive
func isDriveRoot(vpath string) bool {
	parts := strings.SplitN(arozfs.ToSlash(vpath), ":", 2)
	if len(parts) != 2 {
		return false
	}
	subpath, err := arozfs.CleanSubpath(parts[1])
	return err == nil && subpath == "/"
}

// sameOrInside reports whether dest is src, or lies inside the folder src,
// on the same storage
func sameOrInside(srcFsh *filesystem.FileSystemHandler, src string, destFsh *filesystem.FileSystemHandler, dest string) bool {
	if !filesystem.SameFileSystem(srcFsh, destFsh) {
		return false
	}
	if src == dest {
		return true
	}
	prefix := src
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	return strings.HasPrefix(dest, prefix)
}

// treeSize returns the size of a file, or the total size of the files in a folder
func treeSize(fsa filesystem.FileSystemAbstraction, rpath string) int64 {
	info, err := fsa.Stat(rpath)
	if err != nil {
		return 0
	}
	if !info.IsDir() {
		return info.Size()
	}
	total := int64(0)
	fsa.Walk(rpath, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			total += info.Size()
		}
		return nil
	})
	return total
}

// copyFile copies one file over to dest, replacing a file that is already there
func copyFile(u *user.User, srcFsh *filesystem.FileSystemHandler, src string, destFsh *filesystem.FileSystemHandler, dest string) error {
	destAbs := destFsh.FileSystemAbstraction
	replaced := int64(0)
	if st, err := destAbs.Stat(dest); err == nil {
		if st.IsDir() {
			return errors.New("cannot replace a folder with a file: " + path.Base(dest))
		}
		replaced = st.Size()
	}

	f, err := srcFsh.FileSystemAbstraction.ReadStream(src)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := destAbs.WriteStream(dest, f, 0755); err != nil {
		return err
	}

	if quotaCounts(u, destFsh) {
		u.StorageQuota.ReclaimSpace(replaced)
		u.StorageQuota.AllocateSpace(destAbs.GetFileSize(dest))
	}
	return nil
}

/*
copyPath copies the file or folder src to dest, the full path of the copy.

The folder dest goes into must exist. Something already at dest is an error
unless overwrite is set: then a file replaces a file, and a folder is merged
into a folder, replacing the files of the same name. A file never replaces a
folder or the other way round.
*/
func copyPath(u *user.User, srcFsh *filesystem.FileSystemHandler, src string, destFsh *filesystem.FileSystemHandler, dest string, overwrite bool) error {
	srcAbs := srcFsh.FileSystemAbstraction
	destAbs := destFsh.FileSystemAbstraction
	src, dest = cleanRpath(src), cleanRpath(dest)

	info, err := srcAbs.Stat(src)
	if err != nil {
		return err
	}
	if sameOrInside(srcFsh, src, destFsh, dest) {
		if src == dest {
			return errSameFile
		}
		return errIntoItself
	}
	if !destAbs.IsDir(path.Dir(dest)) {
		return errNoDestFolder
	}
	if st, err := destAbs.Stat(dest); err == nil {
		if st.IsDir() != info.IsDir() {
			if info.IsDir() {
				return errors.New("cannot replace a file with a folder")
			}
			return errors.New("cannot replace a folder with a file")
		}
		if !overwrite {
			return errDestExists
		}
	}

	if quotaCounts(u, destFsh) && !u.StorageQuota.HaveSpace(treeSize(srcAbs, src)) {
		return errors.New("storage quota full")
	}

	if !info.IsDir() {
		return copyFile(u, srcFsh, src, destFsh, dest)
	}

	return srcAbs.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(cleanRpath(p), src)
		target := dest + rel
		if info.IsDir() {
			if st, err := destAbs.Stat(target); err == nil {
				if !st.IsDir() {
					return errors.New("cannot replace a file with a folder: " + path.Base(target))
				}
				return nil
			}
			return destAbs.MkdirAll(target, 0755)
		}
		return copyFile(u, srcFsh, cleanRpath(p), destFsh, target)
	})
}

/*
movePath moves the file or folder src to dest, the full path it gets.

On one storage it is a rename; between two it is a copy, then the source is
removed. Something already at dest is an error, except a file when overwrite
is set, which is then replaced.
*/
func movePath(u *user.User, srcFsh *filesystem.FileSystemHandler, src string, destFsh *filesystem.FileSystemHandler, dest string, overwrite bool) error {
	srcAbs := srcFsh.FileSystemAbstraction
	destAbs := destFsh.FileSystemAbstraction
	src, dest = cleanRpath(src), cleanRpath(dest)

	info, err := srcAbs.Stat(src)
	if err != nil {
		return err
	}
	if sameOrInside(srcFsh, src, destFsh, dest) {
		if src == dest {
			return errSameFile
		}
		return errIntoItself
	}
	if !destAbs.IsDir(path.Dir(dest)) {
		return errNoDestFolder
	}

	replaced := int64(0)
	if st, err := destAbs.Stat(dest); err == nil {
		if info.IsDir() || st.IsDir() || !overwrite {
			return errDestExists
		}
		replaced = st.Size()
	}

	if filesystem.SameFileSystem(srcFsh, destFsh) {
		if err := srcAbs.Rename(src, dest); err == nil {
			if quotaCounts(u, destFsh) {
				u.StorageQuota.ReclaimSpace(replaced)
			}
			return nil
		}
		//The storage cannot rename this, copy it over and remove it instead
	}

	size := treeSize(srcAbs, src)
	if err := copyPath(u, srcFsh, src, destFsh, dest, overwrite); err != nil {
		return err
	}
	if err := srcAbs.RemoveAll(src); err != nil {
		return err
	}
	if quotaCounts(u, srcFsh) {
		u.StorageQuota.ReclaimSpace(size)
	}
	return nil
}

/*
readRange reads length bytes from offset. A negative offset counts back from
the end of the file and a negative length reads to the end. A range past the
end of the file is cut short; nothing is left when it starts past the end.
*/
func readRange(fsa filesystem.FileSystemAbstraction, rpath string, offset int64, length int64) ([]byte, error) {
	info, err := fsa.Stat(rpath)
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, errors.New("is a folder: " + path.Base(cleanRpath(rpath)))
	}

	size := info.Size()
	if offset < 0 {
		offset += size
		if offset < 0 {
			offset = 0
		}
	}
	if offset >= size || length == 0 {
		return []byte{}, nil
	}
	if length < 0 || length > size-offset {
		length = size - offset
	}
	if length > maxReadRange {
		return nil, errors.New("range too large, read at most 64 MiB at a time")
	}

	var r io.Reader
	if f, err := fsa.Open(rpath); err == nil {
		defer f.Close()
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			//Cannot seek: read up to the offset instead
			if _, err := io.CopyN(io.Discard, f, offset); err != nil {
				return nil, err
			}
		}
		r = f
	} else {
		//Storage that only streams: skip up to the offset
		rc, err := fsa.ReadStream(rpath)
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		if _, err := io.CopyN(io.Discard, rc, offset); err != nil {
			return nil, err
		}
		r = rc
	}

	buf := make([]byte, length)
	n, err := io.ReadFull(r, buf)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return nil, err
	}
	return buf[:n], nil
}

// appendToFile adds data to the end of a file, creating the file when it is
// not there. Storage that cannot open a file for writing gets the file read,
// extended and written back.
func appendToFile(fsa filesystem.FileSystemAbstraction, rpath string, data []byte) error {
	if f, err := fsa.OpenFile(rpath, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0755); err == nil {
		//Some remote storage ignores O_APPEND, so go to the end on purpose
		if _, err := f.Seek(0, io.SeekEnd); err != nil {
			f.Close()
			return err
		}
		_, werr := f.Write(data)
		cerr := f.Close()
		if werr != nil {
			return werr
		}
		return cerr
	}

	content := []byte{}
	if fsa.FileExists(rpath) {
		old, err := fsa.ReadFile(rpath)
		if err != nil {
			return err
		}
		content = old
	}
	return fsa.WriteFile(rpath, append(content, data...), 0755)
}

// hashFile returns the hex digest of a file, md5 or sha256
func hashFile(fsa filesystem.FileSystemAbstraction, rpath string, algorithm string) (string, error) {
	var h hash.Hash
	switch algorithm {
	case "md5":
		h = md5.New()
	case "sha256":
		h = sha256.New()
	default:
		return "", errors.New("unsupported hash " + algorithm)
	}
	f, err := fsa.ReadStream(rpath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
