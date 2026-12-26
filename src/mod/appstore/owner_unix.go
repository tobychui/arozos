//go:build !windows

package appstore

import (
	"os"
	"syscall"
)

// folderOwner returns the user and group a folder belongs to
func folderOwner(folder string) (int, int, bool) {
	info, err := os.Stat(folder)
	if err != nil {
		return 0, 0, false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, false
	}
	return int(stat.Uid), int(stat.Gid), true
}
