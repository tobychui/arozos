package agi

import (
	"runtime"
	"strings"
	"sync"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
)

/*
	sysinfo.getHostInfo

	What the host is: its operating system, kernel, architecture and
	processor.  None of it changes while ArozOS runs, so it is read once.
	The platform name and the processor model come from build-tagged files
	(agi.sysinfo.host_*.go), which read them without starting programs.
*/

// HostInfo describes the machine ArozOS runs on
type HostInfo struct {
	OS       string `json:"os"`       //runtime.GOOS, e.g. linux
	Arch     string `json:"arch"`     //runtime.GOARCH, e.g. arm64
	Platform string `json:"platform"` //e.g. Debian 12.5, Windows 10 Pro; "" when unknown
	Kernel   string `json:"kernel"`   //kernel version, "" when unknown
	CPU      string `json:"cpu"`      //processor model, "" when unknown
	Threads  int    `json:"threads"`  //logical processors
}

var (
	hostInfoOnce  sync.Once
	hostInfoValue HostInfo
)

func hostInfo() HostInfo {
	hostInfoOnce.Do(func() {
		kernel, _ := host.KernelVersion()
		if i := strings.Index(kernel, " Build "); i > 0 {
			kernel = kernel[:i] //Windows repeats the build: 10.0.19045.6466 Build 19045.6466
		}
		hostInfoValue = HostInfo{
			OS:       runtime.GOOS,
			Arch:     runtime.GOARCH,
			Platform: strings.TrimSpace(hostPlatform()),
			Kernel:   strings.TrimSpace(kernel),
			CPU:      tidyCPUModel(hostCPUModel()),
			Threads:  runtime.NumCPU(),
		}
	})
	return hostInfoValue
}

// cpuInfoModel is the model of the first processor gopsutil reports
func cpuInfoModel() string {
	list, err := cpu.Info()
	if err != nil {
		return ""
	}
	for _, c := range list {
		if c.ModelName != "" {
			return c.ModelName
		}
	}
	return ""
}

// tidyCPUModel drops the padding and repeated spaces some processors
// carry in their brand string
func tidyCPUModel(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// titleFirst capitalises the first letter: gopsutil names Linux
// distributions by their lower case id (debian, ubuntu)
func titleFirst(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}
