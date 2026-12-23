//go:build linux

package perfmon

import "imuslab.com/arozos/mod/info/sysfs"

func hostSource() source {
	return &procSource{tree: sysfs.Host()}
}
