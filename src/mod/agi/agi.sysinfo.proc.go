package agi

import (
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/robertkrimen/otto"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/procinfo"
	usageinfo "imuslab.com/arozos/mod/info/usageinfo"
)

/*
	sysinfo: processes and load, for the Terminal's top / ps / uptime

	    sysinfo.getSystemLoad()   {uptime, cores, load, cpu}, every user
	        uptime  seconds since the host booted (0 when unknown)
	        cores   logical processors
	        load    [1, 5, 15 minute load average], null on Windows
	        cpu     {user, system, idle, iowait, other} in percent of all
	                processors since the previous call, null when unknown
	    sysinfo.getProcesses()    [procinfo.Process], administrators only

	CPU figures are differences between two readings. Readings are shared by
	every caller; when the last one is older than sampleMaxAge the functions
	take one, wait sampleWarmup and read again, so the first call is slower.
	Nothing here starts a program: see mod/info/procinfo for the processes, and
	gopsutil for the rest.
*/

const (
	sampleMaxAge = 30 * time.Second
	sampleWarmup = 400 * time.Millisecond
)

// agiProcSampler is shared by every script, so the readings of one serve the
// next
var agiProcSampler = procinfo.NewSampler()

// CPULoad is the cpu field of sysinfo.getSystemLoad(), in percent
type CPULoad struct {
	User   float64 `json:"user"`
	System float64 `json:"system"`
	Idle   float64 `json:"idle"`
	IOWait float64 `json:"iowait"`
	Other  float64 `json:"other"` //nice, interrupts, steal, ...
}

// SystemLoad is the result of sysinfo.getSystemLoad()
type SystemLoad struct {
	Uptime uint64    `json:"uptime"`
	Cores  int       `json:"cores"`
	Load   []float64 `json:"load"`
	CPU    *CPULoad  `json:"cpu"`
}

// cpuSampler keeps the previous reading of the processor times
type cpuSampler struct {
	mu    sync.Mutex
	at    time.Time
	prev  cpu.TimesStat
	now   func() time.Time
	sleep func(time.Duration)
	read  func() (cpu.TimesStat, error)
}

var agiCPUSampler = &cpuSampler{now: time.Now, sleep: time.Sleep, read: readCPUTimes}

func readCPUTimes() (cpu.TimesStat, error) {
	t, err := cpu.Times(false)
	if err != nil {
		return cpu.TimesStat{}, err
	}
	if len(t) == 0 {
		return cpu.TimesStat{}, errors.New("no processor times")
	}
	return t[0], nil
}

// sample returns the processor use since the previous call, or nil
func (s *cpuSampler) sample() *CPULoad {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.prev, !s.at.IsZero() && s.now().Sub(s.at) <= sampleMaxAge
	if !ok {
		first, err := s.read()
		if err != nil {
			return nil
		}
		prev = first
		s.sleep(sampleWarmup)
	}
	cur, err := s.read()
	if err != nil {
		return nil
	}
	s.prev, s.at = cur, s.now()
	return cpuLoadBetween(prev, cur)
}

// cpuLoadBetween splits the processor time between two readings
func cpuLoadBetween(a, b cpu.TimesStat) *CPULoad {
	d := func(x, y float64) float64 {
		if y < x {
			return 0
		}
		return y - x
	}
	user := d(a.User, b.User)
	system := d(a.System, b.System)
	idle := d(a.Idle, b.Idle)
	iowait := d(a.Iowait, b.Iowait)
	other := d(a.Nice, b.Nice) + d(a.Irq, b.Irq) + d(a.Softirq, b.Softirq) + d(a.Steal, b.Steal)
	total := user + system + idle + iowait + other
	if total <= 0 {
		return &CPULoad{Idle: 100}
	}
	pc := func(v float64) float64 { return v / total * 100 }
	return &CPULoad{User: pc(user), System: pc(system), Idle: pc(idle), IOWait: pc(iowait), Other: pc(other)}
}

// jsonText encodes v for a script to JSON.parse
func jsonText(v interface{}) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "null"
	}
	return string(b)
}

// systemLoad gathers the result of sysinfo.getSystemLoad()
func systemLoad() SystemLoad {
	out := SystemLoad{CPU: agiCPUSampler.sample(), Load: loadAverage()}
	if up, err := host.Uptime(); err == nil {
		out.Uptime = up
	}
	_, out.Cores = usageinfo.GetCPUCounts()
	return out
}

func (g *Gateway) injectProcessFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User

	vm.Set("_sysinfo_getload", func(call otto.FunctionCall) otto.Value {
		v, err := vm.ToValue(jsonText(systemLoad()))
		if err != nil {
			return otto.NullValue()
		}
		return v
	})

	vm.Set("_sysinfo_getprocs", func(call otto.FunctionCall) otto.Value {
		if u == nil || !u.IsAdmin() {
			return g.RaiseError(vm, errNamePermission, errors.New("Permission Denied: getProcesses requires admin permission"))
		}
		_, total := usageinfo.GetNumericRAMUsage()
		ramTotal := uint64(0)
		if total > 0 {
			ramTotal = uint64(total)
		}
		list, err := agiProcSampler.Sample(ramTotal)
		if err != nil {
			return g.RaiseError(vm, errNameAGI, err)
		}
		v, err := vm.ToValue(jsonText(list))
		if err != nil {
			return otto.NullValue()
		}
		return v
	})

	vm.Set("_sysinfo_gethost", func(call otto.FunctionCall) otto.Value {
		v, err := vm.ToValue(jsonText(hostInfo()))
		if err != nil {
			return otto.NullValue()
		}
		return v
	})

	//nolint:errcheck
	vm.Run(`
		sysinfo.getHostInfo = function() { return JSON.parse(_sysinfo_gethost()); };
		sysinfo.getSystemLoad = function() { return JSON.parse(_sysinfo_getload()); };
		sysinfo.getProcesses = function() { return JSON.parse(_sysinfo_getprocs()); };
	`)
}
