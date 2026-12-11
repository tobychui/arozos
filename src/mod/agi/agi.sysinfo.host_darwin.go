//go:build darwin

package agi

import "golang.org/x/sys/unix"

// hostPlatform is macOS and its version, read with sysctl (gopsutil starts
// sw_vers for it)
func hostPlatform() string {
	v, err := unix.Sysctl("kern.osproductversion")
	if err != nil || v == "" {
		return "macOS"
	}
	return "macOS " + v
}

func hostCPUModel() string {
	return cpuInfoModel()
}
