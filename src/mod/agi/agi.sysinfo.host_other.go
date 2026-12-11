//go:build !windows && !darwin

package agi

import "github.com/shirou/gopsutil/v4/host"

// hostPlatform is the distribution and its version, e.g. Debian 12.5
func hostPlatform() string {
	platform, _, version, err := host.PlatformInformation()
	if err != nil || platform == "" {
		return ""
	}
	if version == "" {
		return titleFirst(platform)
	}
	return titleFirst(platform) + " " + version
}

func hostCPUModel() string {
	return cpuInfoModel()
}
