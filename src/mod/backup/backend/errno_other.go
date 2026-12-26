//go:build !windows

package backend

import "syscall"

var (
	noSpace = []syscall.Errno{syscall.ENOSPC, syscall.EDQUOT}
	badDisk = []syscall.Errno{syscall.EIO}
)
