//go:build freebsd

package docker

// hostLoadAvg is not wired up on FreeBSD (no /proc/loadavg); report unavailable
// so the UI hides the value.
func hostLoadAvg() (float64, float64, float64, bool) {
	return 0, 0, 0, false
}
