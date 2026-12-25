package backend

import (
	"context"
	"errors"
	"slices"
	"strings"
)

// isOneOf reports whether err wraps one of the listed error numbers. The
// numbers differ between systems, so the lists are in the errno_*.go files.
func isOneOf[E interface {
	comparable
	error
}](err error, list []E) bool {
	var e E
	return errors.As(err, &e) && slices.Contains(list, e)
}

// IsNoSpace reports whether a write failed because the disk is full or a
// quota is used up, as far as the error says so.
func IsNoSpace(err error) bool { return isOneOf(err, noSpace) }

// IsDiskError reports whether a read failed because the disk could not read
// its sectors, as opposed to a file that is locked or not allowed.
func IsDiskError(err error) bool { return isOneOf(err, badDisk) }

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
