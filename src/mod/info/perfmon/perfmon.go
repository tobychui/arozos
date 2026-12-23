// Package perfmon measures how busy the host is: processors, memory, disks
// and network adapters, once a second, for the Performance page of the Task
// Manager.
//
// A Monitor only measures while someone asks for its samples, so a server
// nobody looks at does no extra work. Counters come from the Win32 API on
// Windows and from /proc and /sys on Linux; other systems get what gopsutil
// knows. Nothing here starts a program.
package perfmon

import (
	"sync"
	"time"
)

const (
	normalInterval = time.Second
	fastInterval   = 500 * time.Millisecond
	firstInterval  = 300 * time.Millisecond //so that a new viewer sees something soon
	idleAfter      = 30 * time.Second       //without a request
	keepSamples    = 130                    //a minute at the fast interval, and some
	factsMaxAge    = 10 * time.Second
)

// Sample is what happened since the sample before it
type Sample struct {
	Seq       uint64              `json:"seq"`
	Time      int64               `json:"t"`     //unix milliseconds
	CPU       float64             `json:"cpu"`   //percent of all processors
	Cores     []float64           `json:"cores"` //percent of each logical processor
	MHz       float64             `json:"mhz"`   //current speed, 0 when unknown
	Processes uint64              `json:"processes"`
	Threads   uint64              `json:"threads"`
	Handles   uint64              `json:"handles"` //open files on Linux; 0 when unknown
	Uptime    uint64              `json:"uptime"`  //seconds
	Memory    Memory              `json:"memory"`
	Disks     map[string]DiskLoad `json:"disks"`
	Nets      map[string]NetLoad  `json:"nets"`
}

// Memory is the use of the RAM in bytes; 0 stands for unknown
type Memory struct {
	Total       uint64 `json:"total"`
	Used        uint64 `json:"used"`
	Available   uint64 `json:"available"`
	Cached      uint64 `json:"cached"`
	Modified    uint64 `json:"modified"` //waits to be written to disk
	Standby     uint64 `json:"standby"`  //cached and free to be used
	Free        uint64 `json:"free"`
	Committed   uint64 `json:"committed"`
	CommitLimit uint64 `json:"commitLimit"`
	Paged       uint64 `json:"paged"`    //kernel pools, Windows only
	NonPaged    uint64 `json:"nonPaged"` //
	SwapUsed    uint64 `json:"swapUsed"` //not on Windows
	SwapTotal   uint64 `json:"swapTotal"`
}

// DiskLoad is the activity of a disk
type DiskLoad struct {
	Active   float64 `json:"active"`   //percent of the time with something to do
	Read     float64 `json:"read"`     //bytes per second
	Write    float64 `json:"write"`    //bytes per second
	Response float64 `json:"response"` //average milliseconds a request took
}

// NetLoad is the traffic of a network adapter in bytes per second
type NetLoad struct {
	Received float64 `json:"rx"`
	Sent     float64 `json:"tx"`
}

// Facts is what hardly changes. The keys of the disks and adapters are those
// of the samples.
type Facts struct {
	CPU    CPUFacts   `json:"cpu"`
	Memory RAMFacts   `json:"memory"`
	Disks  []DiskFact `json:"disks"`
	Nets   []NetFact  `json:"nets"`
}

// CPUFacts describes the processors; zero values are unknown
type CPUFacts struct {
	Name           string  `json:"name"`
	BaseMHz        float64 `json:"baseMHz"`
	Sockets        int     `json:"sockets"`
	Cores          int     `json:"cores"`
	Logical        int     `json:"logical"`
	L1             uint64  `json:"l1"`
	L2             uint64  `json:"l2"`
	L3             uint64  `json:"l3"`
	Virtualization bool    `json:"virtualization"` //known to be available
	VirtualMachine bool    `json:"virtualMachine"` //the host itself is one
}

// RAMFacts describes the memory modules; zero values are unknown
type RAMFacts struct {
	Installed  uint64 `json:"installed"`
	Speed      uint32 `json:"speed"` //MT/s
	Type       string `json:"type"`  //e.g. DDR4
	FormFactor string `json:"formFactor"`
	SlotsUsed  int    `json:"slotsUsed"`
	Slots      int    `json:"slots"`
}

// DiskFact describes a physical disk
type DiskFact struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"` //0, 1, ... on Windows, sda on Linux
	Model   string   `json:"model"`
	Kind    string   `json:"kind"` //hdd, ssd, card, removable; "" when unknown
	Bus     string   `json:"bus"`
	Size    uint64   `json:"size"`
	Volumes []string `json:"volumes"` //drive letters or mount points
	System  bool     `json:"system"`  //holds the operating system
}

// NetFact describes a network adapter
type NetFact struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Kind        string   `json:"kind"`    //ethernet, wifi or other
	Speed       uint64   `json:"speed"`   //bits per second, 0 when unknown
	Gateway     bool     `json:"gateway"` //leads to other networks
	MAC         string   `json:"mac"`
	Addresses   []string `json:"addresses"`
}

// cpuTimes counts the time a processor has worked, in any unit
type cpuTimes struct {
	busy, total float64
}

type diskCounters struct {
	busy        time.Duration //time with something to do
	waited      time.Duration //sum over all requests
	requests    uint64
	read, write uint64 //bytes
}

type netCounters struct {
	rx, tx uint64 //bytes
}

// reading is one look at the counters of the host
type reading struct {
	at        time.Time
	cpus      []cpuTimes
	mhz       float64
	memory    Memory
	disks     map[string]diskCounters
	nets      map[string]netCounters
	processes uint64
	threads   uint64
	handles   uint64
	uptime    uint64
}

// source is the host; tests bring their own
type source interface {
	read() (*reading, error)
	facts() Facts
}

// Monitor measures while its samples are asked for
type Monitor struct {
	src   source
	now   func() time.Time
	sleep func(time.Duration)

	mu          sync.Mutex
	running     bool
	wantedUntil time.Time
	fastUntil   time.Time
	samples     []Sample
	seq         uint64
	err         error

	factsMu sync.Mutex
	factsAt time.Time
	known   Facts
}

// New returns a monitor of this host
func New() *Monitor {
	return newMonitor(hostSource())
}

func newMonitor(src source) *Monitor {
	return &Monitor{src: src, now: time.Now, sleep: time.Sleep}
}

// Since returns the samples after the one with the given number, oldest
// first, and starts measuring when nobody asked for a while. fast asks for
// two samples a second. The error is why the last reading failed.
func (m *Monitor) Since(seq uint64, fast bool) ([]Sample, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	m.wantedUntil = now.Add(idleAfter)
	if fast {
		m.fastUntil = now.Add(idleAfter / 5)
	}
	if !m.running {
		m.running = true
		go m.run()
	}
	if seq > m.seq {
		seq = 0 //numbers from before the server started again
	}
	out := []Sample{}
	for _, s := range m.samples {
		if s.Seq > seq {
			out = append(out, s)
		}
	}
	return out, m.err
}

// Latest returns the newest sample
func (m *Monitor) Latest() (Sample, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.samples) == 0 {
		return Sample{}, false
	}
	return m.samples[len(m.samples)-1], true
}

// run measures until nobody asks any more
func (m *Monitor) run() {
	var prev *reading
	wait := time.Duration(0)
	for {
		m.sleep(wait)
		cur, err := m.src.read()

		m.mu.Lock()
		now := m.now()
		if now.After(m.wantedUntil) {
			//A gap in the graph is worse than an empty one: start over
			m.running, m.samples = false, nil
			m.mu.Unlock()
			return
		}
		m.err = err
		wait = normalInterval
		if now.Before(m.fastUntil) {
			wait = fastInterval
		}
		switch {
		case err != nil:
			prev = nil
		case prev == nil:
			prev, wait = cur, firstInterval
		default:
			m.seq++
			s := between(prev, cur)
			s.Seq = m.seq
			m.samples = append(m.samples, s)
			if len(m.samples) > keepSamples {
				m.samples = append([]Sample(nil), m.samples[len(m.samples)-keepSamples:]...)
			}
			prev = cur
		}
		m.mu.Unlock()
	}
}

// Facts returns what hardly changes, read again when it is a few seconds old
// as disks and adapters come and go
func (m *Monitor) Facts() Facts {
	m.factsMu.Lock()
	defer m.factsMu.Unlock()
	if m.factsAt.IsZero() || m.now().Sub(m.factsAt) > factsMaxAge {
		m.known, m.factsAt = m.src.facts(), m.now()
	}
	return m.known
}

// between turns two readings into what happened from one to the other.
// Counters that went back (a disk or adapter was replaced, a processor went
// offline) count as nothing.
func between(a, b *reading) Sample {
	s := Sample{
		Time: b.at.UnixMilli(), MHz: b.mhz, Processes: b.processes, Threads: b.threads, Handles: b.handles,
		Uptime: b.uptime, Memory: b.memory, Cores: make([]float64, len(b.cpus)),
		Disks: map[string]DiskLoad{}, Nets: map[string]NetLoad{},
	}
	elapsed := b.at.Sub(a.at)
	var busy, total float64
	for i, cur := range b.cpus {
		if i >= len(a.cpus) {
			break
		}
		db, dt := cur.busy-a.cpus[i].busy, cur.total-a.cpus[i].total
		if dt <= 0 || db < 0 {
			continue
		}
		s.Cores[i] = min(db/dt*100, 100)
		busy, total = busy+min(db, dt), total+dt
	}
	if total > 0 {
		s.CPU = busy / total * 100
	}
	if elapsed <= 0 {
		return s
	}
	perSecond := func(from, to uint64) float64 {
		if to < from {
			return 0
		}
		return float64(to-from) / elapsed.Seconds()
	}
	for id, cur := range b.disks {
		old, ok := a.disks[id]
		if !ok {
			s.Disks[id] = DiskLoad{}
			continue
		}
		load := DiskLoad{Read: perSecond(old.read, cur.read), Write: perSecond(old.write, cur.write)}
		load.Active = max(0, min(float64(cur.busy-old.busy)/float64(elapsed)*100, 100))
		if cur.requests > old.requests && cur.waited > old.waited {
			load.Response = float64((cur.waited - old.waited).Microseconds()) / 1000 / float64(cur.requests-old.requests)
		}
		s.Disks[id] = load
	}
	for id, cur := range b.nets {
		old, ok := a.nets[id]
		if !ok {
			old = cur
		}
		s.Nets[id] = NetLoad{Received: perSecond(old.rx, cur.rx), Sent: perSecond(old.tx, cur.tx)}
	}
	return s
}
