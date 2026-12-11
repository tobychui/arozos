//go:build windows

package agi

import "imuslab.com/arozos/mod/info/wininfo"

// hostPlatform is the edition of Windows, e.g. Windows 10 Pro
func hostPlatform() string {
	name, err := wininfo.OSName()
	if err != nil {
		return "Windows"
	}
	return name
}

func hostCPUModel() string {
	p, err := wininfo.ProcessorInfo()
	if err != nil {
		return ""
	}
	return p.Name
}
