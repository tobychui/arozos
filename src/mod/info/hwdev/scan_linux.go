//go:build linux

package hwdev

import (
	"golang.org/x/sys/unix"
	"imuslab.com/arozos/mod/info/sysfs"
)

func hostScanner() scanner {
	return newSysScanner(sysfs.Host(), func(mount string) (uint64, uint64, bool) {
		var st unix.Statfs_t
		if unix.Statfs(mount, &st) != nil {
			return 0, 0, false
		}
		unit := uint64(st.Bsize)
		return uint64(st.Blocks) * unit, uint64(st.Bavail) * unit, true
	})
}
