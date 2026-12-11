package agi

import (
	"encoding/json"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/robertkrimen/otto"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/process"
	"imuslab.com/arozos/mod/agi/static"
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
	    sysinfo.getProcesses()    [ProcessInfo], administrators only

	CPU figures are differences between two readings. Readings are shared by
	every caller; when the last one is older than sampleMaxAge the functions
	take one, wait sampleWarmup and read again, so the first call is slower.
	Nothing here starts a program: gopsutil reads /proc on Linux, the Win32
	API on Windows and sysctl on macOS, where the process state is left out
	because gopsutil asks ps for it (procstate_*.go).
*/

const (
	sampleMaxAge = 30 * time.Second
	sampleWarmup = 400 * time.Millisecond
	maxCommand   = 4096 //longest command line returned, in bytes
)

// ProcessInfo is one entry of sysinfo.getProcesses()
type ProcessInfo struct {
	PID     int32   `json:"pid"`
	PPID    int32   `json:"ppid"`
	Name    string  `json:"name"`
	User    string  `json:"user"`
	Command string  `json:"command"`
	State   string  `json:"state"`   //R running, S sleeping, D disk wait, Z zombie, T stopped, I idle; "" unknown
	CPU     float64 `json:"cpu"`     //percent of one processor since the previous reading
	Time    float64 `json:"time"`    //processor seconds used so far
	RSS     uint64  `json:"rss"`     //resident memory in bytes
	VMS     uint64  `json:"vms"`     //virtual memory in bytes
	Memory  float64 `json:"mem"`     //RSS in percent of the RAM
	Threads int32   `json:"threads"` //0 when unknown
	Started int64   `json:"started"` //unix milliseconds, 0 when unknown
}

// procKey tells processes apart when the system reuses a pid
type procKey struct {
	pid     int32
	created int64
}

// procStatic holds what does not change while a process runs
type procStatic struct {
	ppid    int32
	name    string
	user    string
	command string
}

// procRecord is one reading of one process
type procRecord struct {
	key     procKey
	static  *procStatic //nil when the sampler already has it
	cpuTime float64
	rss     uint64
	vms     uint64
	threads int32
	state   string
}

// procSampler turns readings into CPU percentages; read and now are
// replaced in tests
type procSampler struct {
	mu     sync.Mutex
	at     time.Time
	times  map[procKey]float64
	static map[procKey]procStatic
	now    func() time.Time
	sleep  func(time.Duration)
	read   func(needStatic func(procKey) bool) ([]procRecord, error)
}

func newProcSampler() *procSampler {
	return &procSampler{now: time.Now, sleep: time.Sleep, read: readProcesses}
}

var agiProcSampler = newProcSampler()

// sample returns every process, sorted by pid; ramTotal (bytes, 0 when
// unknown) gives the memory percentages
func (s *procSampler) sample(ramTotal uint64) ([]ProcessInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	need := func(k procKey) bool { _, ok := s.static[k]; return !ok }

	prevAt, prevTimes := s.at, s.times
	if prevAt.IsZero() || s.now().Sub(prevAt) > sampleMaxAge {
		recs, err := s.read(need)
		if err != nil {
			return nil, err
		}
		s.keep(recs)
		prevAt, prevTimes = s.now(), timesOf(recs)
		s.sleep(sampleWarmup)
	}
	recs, err := s.read(need)
	if err != nil {
		return nil, err
	}
	now := s.now()
	s.keep(recs)
	elapsed := now.Sub(prevAt).Seconds()

	out := make([]ProcessInfo, 0, len(recs))
	for _, r := range recs {
		st := s.static[r.key]
		info := ProcessInfo{
			PID: r.key.pid, PPID: st.ppid, Name: st.name, User: st.user, Command: st.command,
			State: r.state, Time: r.cpuTime, RSS: r.rss, VMS: r.vms, Threads: r.threads, Started: r.key.created,
		}
		if prev, ok := prevTimes[r.key]; ok {
			info.CPU = cpuPercent(prev, r.cpuTime, elapsed)
		} else if r.key.created > 0 {
			//started since the previous reading: its whole life
			info.CPU = cpuPercent(0, r.cpuTime, float64(now.UnixMilli()-r.key.created)/1000)
		}
		if ramTotal > 0 {
			info.Memory = float64(r.rss) / float64(ramTotal) * 100
		}
		out = append(out, info)
	}
	s.at, s.times = now, timesOf(recs)
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	return out, nil
}

// keep stores the static parts of new processes and forgets ended ones
func (s *procSampler) keep(recs []procRecord) {
	next := make(map[procKey]procStatic, len(recs))
	for _, r := range recs {
		if r.static != nil {
			next[r.key] = *r.static
		} else if st, ok := s.static[r.key]; ok {
			next[r.key] = st
		}
	}
	s.static = next
}

func timesOf(recs []procRecord) map[procKey]float64 {
	m := make(map[procKey]float64, len(recs))
	for _, r := range recs {
		m[r.key] = r.cpuTime
	}
	return m
}

// cpuPercent is the share of one processor used between two readings of
// processor seconds taken elapsed seconds apart
func cpuPercent(prev, cur, elapsed float64) float64 {
	if elapsed <= 0 || cur < prev {
		return 0
	}
	return (cur - prev) / elapsed * 100
}

// procTableEntry is what processTable knows of a process
type procTableEntry struct {
	ppid    int32
	threads int32
	name    string //"" when unknown
}

// stateLetter turns a gopsutil status into the letter ps shows
func stateLetter(status string) string {
	switch status {
	case process.Running:
		return "R"
	case process.Sleep:
		return "S"
	case process.Blocked, process.Wait:
		return "D"
	case process.Zombie:
		return "Z"
	case process.Stop:
		return "T"
	case process.Idle:
		return "I"
	case process.Lock:
		return "L"
	}
	return ""
}

// readProcesses reads every process through gopsutil. A process that ends
// or refuses a question still appears with what could be read.
func readProcesses(needStatic func(procKey) bool) ([]procRecord, error) {
	pids, err := process.Pids()
	if err != nil {
		return nil, err
	}
	table := processTable()
	out := make([]procRecord, 0, len(pids))
	for _, pid := range pids {
		entry, inTable := table[pid]
		p := &process.Process{Pid: pid}
		created, err := p.CreateTime()
		if err != nil {
			created = 0
		}
		r := procRecord{key: procKey{pid: pid, created: created}}
		if needStatic(r.key) {
			st := procStatic{ppid: entry.ppid}
			if !inTable {
				st.ppid, _ = p.Ppid()
			}
			st.name, _ = p.Name()
			if st.name == "" {
				st.name = entry.name
			}
			st.user, _ = p.Username()
			st.command, _ = p.Cmdline()
			if len(st.command) > maxCommand {
				st.command = st.command[:maxCommand]
			}
			r.static = &st
		}
		if t, err := p.Times(); err == nil && t != nil {
			r.cpuTime = t.User + t.System
		}
		if m, err := p.MemoryInfo(); err == nil && m != nil {
			r.rss, r.vms = m.RSS, m.VMS
		}
		if inTable {
			r.threads = entry.threads
		} else {
			r.threads, _ = p.NumThreads()
		}
		r.state = processState(p)
		out = append(out, r)
	}
	return out, nil
}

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
		list, err := agiProcSampler.sample(ramTotal)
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
