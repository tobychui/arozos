// Package procinfo lists the processes of the host with their processor and
// memory use, for the Task Manager and the sysinfo AGI library.
//
// Nothing here starts a program. Windows answers with one system call for all
// processes, Linux is read from /proc, and other systems go through gopsutil.
package procinfo

import (
	"sort"
	"sync"
	"time"
)

/*
	CPU figures are differences between two readings. Everyone asking the same
	Sampler shares its readings; when the last one is older than sampleMaxAge a
	sampler takes one, waits sampleWarmup and reads again, so the first call is
	slower.
*/

const (
	sampleMaxAge = 30 * time.Second
	sampleWarmup = 400 * time.Millisecond
	maxCommand   = 4096 //longest command line returned, in bytes
)

// Process is one process of the host. Its JSON form is what
// sysinfo.getProcesses() returns to AGI scripts, so fields added for other
// uses are left out of it.
type Process struct {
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

	Description string `json:"-"` //product text of the program file, Windows only
	Private     uint64 `json:"-"` //resident memory not shared with others; RSS when unknown
	Handles     uint32 `json:"-"` //open handles, Windows only
	Suspended   bool   `json:"-"` //every thread is suspended
}

// procKey tells processes apart when the system reuses a pid
type procKey struct {
	pid     int32
	created int64
}

// procStatic holds what does not change while a process runs
type procStatic struct {
	ppid        int32
	name        string
	user        string
	command     string
	description string
}

// procRecord is one reading of one process
type procRecord struct {
	key       procKey
	static    *procStatic //nil when the sampler already has it
	cpuTime   float64
	rss       uint64
	private   uint64
	vms       uint64
	threads   int32
	handles   uint32
	state     string
	suspended bool
}

// Sampler turns readings into CPU percentages; read and now are
// replaced in tests
type Sampler struct {
	mu     sync.Mutex
	at     time.Time
	times  map[procKey]float64
	static map[procKey]procStatic
	now    func() time.Time
	sleep  func(time.Duration)
	read   func(needStatic func(procKey) bool) ([]procRecord, error)
}

// NewSampler returns a sampler with no readings yet
func NewSampler() *Sampler {
	return &Sampler{now: time.Now, sleep: time.Sleep, read: readProcesses}
}

// Sample returns every process, sorted by pid; ramTotal (bytes, 0 when
// unknown) gives the memory percentages
func (s *Sampler) Sample(ramTotal uint64) ([]Process, error) {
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

	out := make([]Process, 0, len(recs))
	for _, r := range recs {
		st := s.static[r.key]
		info := Process{
			PID: r.key.pid, PPID: st.ppid, Name: st.name, User: st.user, Command: st.command,
			State: r.state, Time: r.cpuTime, RSS: r.rss, VMS: r.vms, Threads: r.threads, Started: r.key.created,
			Description: st.description, Private: r.private, Handles: r.handles, Suspended: r.suspended,
		}
		if prev, ok := prevTimes[r.key]; ok {
			info.CPU = cpuPercent(prev, r.cpuTime, elapsed)
		} else if r.key.created > 0 {
			//started since the previous reading: its whole life
			info.CPU = cpuPercent(0, r.cpuTime, float64(now.UnixMilli()-r.key.created)/1000)
		}
		if info.Private == 0 {
			info.Private = r.rss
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
func (s *Sampler) keep(recs []procRecord) {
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

// shorten keeps command lines at a size worth sending
func shorten(command string) string {
	if len(command) > maxCommand {
		return command[:maxCommand]
	}
	return command
}
