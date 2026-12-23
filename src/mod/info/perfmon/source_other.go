//go:build !windows && !linux

package perfmon

import (
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/mem"
	psnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
	"imuslab.com/arozos/mod/info/usageinfo"
)

// otherSource knows what gopsutil can tell without starting programs; disks
// are left out
type otherSource struct{}

func hostSource() source { return otherSource{} }

func (otherSource) read() (*reading, error) {
	times, err := cpu.Times(true)
	if err != nil {
		if times, err = cpu.Times(false); err != nil {
			return nil, err
		}
	}
	r := &reading{at: time.Now(), disks: map[string]diskCounters{}, nets: map[string]netCounters{}}
	for _, t := range times {
		busy := t.User + t.System + t.Nice + t.Irq
		r.cpus = append(r.cpus, cpuTimes{busy: busy, total: busy + t.Idle})
	}
	if m, err := mem.VirtualMemory(); err == nil {
		r.memory = Memory{Total: m.Total, Used: m.Used, Available: m.Available, Cached: m.Cached, Free: m.Free}
	}
	if pids, err := process.Pids(); err == nil {
		r.processes = uint64(len(pids))
	}
	r.uptime, _ = host.Uptime()
	if list, err := psnet.IOCounters(true); err == nil {
		for _, n := range list {
			if !strings.HasPrefix(n.Name, "lo") && n.BytesRecv+n.BytesSent > 0 {
				r.nets["net"+n.Name] = netCounters{rx: n.BytesRecv, tx: n.BytesSent}
			}
		}
	}
	return r, nil
}

func (otherSource) facts() Facts {
	f := Facts{Disks: []DiskFact{}, Nets: []NetFact{}}
	f.CPU.Cores, f.CPU.Logical = usageinfo.GetCPUCounts()
	if info, err := cpu.Info(); err == nil && len(info) > 0 {
		f.CPU.Name, f.CPU.BaseMHz = info[0].ModelName, info[0].Mhz
	}
	if list, err := psnet.IOCounters(true); err == nil {
		for _, n := range list {
			if strings.HasPrefix(n.Name, "lo") || n.BytesRecv+n.BytesSent == 0 {
				continue
			}
			fact := NetFact{ID: "net" + n.Name, Name: n.Name, Kind: "other"}
			if strings.HasPrefix(n.Name, "en") {
				fact.Kind = "ethernet"
			}
			fact.MAC, fact.Addresses = addressesOf(n.Name)
			f.Nets = append(f.Nets, fact)
		}
	}
	sortFacts(&f)
	return f
}
