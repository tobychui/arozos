package backend

import (
	"context"
	"errors"
	"strings"
	"syscall"
)

func isErrno(err error, list []syscall.Errno) bool {
	var e syscall.Errno
	if !errors.As(err, &e) {
		return false
	}
	for _, x := range list {
		if e == x {
			return true
		}
	}
	return false
}

// IsNoSpace reports whether a write failed because the disk is full or a
// quota is used up, as far as the error says so.
func IsNoSpace(err error) bool { return isErrno(err, noSpace) }

// IsDiskError reports whether a read failed because the disk could not read
// its sectors, as opposed to a file that is locked or not allowed.
func IsDiskError(err error) bool { return isErrno(err, badDisk) }

// CheckWritable writes and deletes a small object called name. After a file
// could not be written it tells whether that is because of the file, such as a
// name the location cannot store, or whether nothing can be written any more.
func CheckWritable(ctx context.Context, s Store, name string) error {
	const text = "write test"
	if err := s.Put(ctx, name, strings.NewReader(text), int64(len(text))); err != nil {
		return err
	}
	return s.Delete(ctx, name)
}
