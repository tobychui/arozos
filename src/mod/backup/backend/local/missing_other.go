//go:build !windows

package local

import (
	"errors"
	"syscall"
)

// throughFile reports the error Unix gives for "a/b" when "a" is a file.
func throughFile(err error) bool {
	return errors.Is(err, syscall.ENOTDIR)
}
