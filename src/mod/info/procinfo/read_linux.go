//go:build linux

package procinfo

import "imuslab.com/arozos/mod/info/sysfs"

var hostProc = newProcReader(sysfs.Host())

func readProcesses(needStatic func(procKey) bool) ([]procRecord, error) {
	return hostProc.read(needStatic)
}
