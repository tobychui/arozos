package perfmon

import (
	"encoding/binary"
	"errors"
	"math"
	"reflect"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/info/smbios"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-6 }

func TestBetween(t *testing.T) {
	start := time.UnixMilli(1_000_000)
	a := &reading{at: start,
		cpus:  []cpuTimes{{10, 100}, {50, 100}, {5, 50}},
		disks: map[string]diskCounters{"sda": {busy: time.Second, waited: time.Second, requests: 10, read: 1000, write: 5000}, "back": {read: 500, busy: time.Hour}},
		nets:  map[string]netCounters{"eth0": {rx: 100, tx: 900}, "back": {rx: 1000, tx: 1}},
	}
	b := &reading{at: start.Add(2 * time.Second), mhz: 3600, processes: 5, threads: 6, handles: 7, uptime: 8,
		cpus:   []cpuTimes{{60, 200}, {50, 200}, {1, 40}, {9, 9}},
		memory: Memory{Total: 9},
		disks: map[string]diskCounters{"sda": {busy: 2 * time.Second, waited: 3 * time.Second, requests: 14, read: 5000, write: 5000},
			"back": {read: 1}, "new": {read: 1 << 40}},
		nets: map[string]netCounters{"eth0": {rx: 2100, tx: 900}, "back": {rx: 5, tx: 3}, "new": {rx: 1 << 40}},
	}
	s := between(a, b)
	if want := []float64{50, 0, 0, 0}; !reflect.DeepEqual(s.Cores, want) {
		t.Errorf("cores = %v, want %v", s.Cores, want)
	}
	if !near(s.CPU, 25) || s.MHz != 3600 || s.Processes != 5 || s.Threads != 6 || s.Handles != 7 || s.Uptime != 8 || s.Memory.Total != 9 {
		t.Errorf("sample = %+v", s)
	}
	if s.Time != 1_002_000 {
		t.Errorf("time = %d", s.Time)
	}
	wantDisks := map[string]DiskLoad{"sda": {Active: 50, Read: 2000, Write: 0, Response: 500}, "back": {}, "new": {}}
	if !reflect.DeepEqual(s.Disks, wantDisks) {
		t.Errorf("disks = %+v", s.Disks)
	}
	wantNets := map[string]NetLoad{"eth0": {Received: 1000}, "back": {Sent: 1}, "new": {}}
	if !reflect.DeepEqual(s.Nets, wantNets) {
		t.Errorf("nets = %+v", s.Nets)
	}
	if s := between(a, a); s.CPU != 0 || len(s.Disks) != 0 {
		t.Errorf("no time passed: %+v", s)
	}
}

// fakeSource is a host with one processor that is half busy
type fakeSource struct {
	mu    sync.Mutex
	reads int
	asked int
	fail  bool
	clock *fakeClock
}

func (f *fakeSource) read() (*reading, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	if f.fail {
		return nil, errors.New("broken")
	}
	n := float64(f.reads)
	return &reading{at: f.clock.now(), cpus: []cpuTimes{{n, 2 * n}}}, nil
}

func (f *fakeSource) facts() Facts { f.asked++; return Facts{CPU: CPUFacts{Cores: f.asked}} }

// fakeClock only moves when the monitor sleeps, which waits for the test
type fakeClock struct {
	mu   sync.Mutex
	at   time.Time
	step chan struct{} //one for each sleep that may end
	naps chan time.Duration
}

func (c *fakeClock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.at }

func (c *fakeClock) sleep(d time.Duration) {
	c.naps <- d
	<-c.step
	c.mu.Lock()
	c.at = c.at.Add(d)
	c.mu.Unlock()
}

func fakeMonitor() (*Monitor, *fakeSource, *fakeClock) {
	c := &fakeClock{at: time.UnixMilli(1_000_000), step: make(chan struct{}), naps: make(chan time.Duration)}
	src := &fakeSource{clock: c}
	return &Monitor{src: src, now: c.now, sleep: c.sleep}, src, c
}

func TestMonitorMeasuresWhileAsked(t *testing.T) {
	m, _, c := fakeMonitor()
	if s, err := m.Since(0, false); len(s) != 0 || err != nil {
		t.Fatalf("first request = %+v, %v", s, err)
	}
	naps := []time.Duration{}
	for i := 0; i < 5; i++ {
		naps = append(naps, <-c.naps)
		c.step <- struct{}{}
	}
	fourth := <-c.naps //the fifth reading is done
	if want := []time.Duration{0, firstInterval, normalInterval, normalInterval, normalInterval}; !reflect.DeepEqual(naps, want) || fourth != normalInterval {
		t.Errorf("waits = %v, %v", naps, fourth)
	}
	s, _ := m.Since(0, true)
	if len(s) != 4 || s[0].Seq != 1 || s[3].Seq != 4 || !near(s[0].CPU, 50) {
		t.Fatalf("samples = %+v", s)
	}
	if s, _ := m.Since(3, true); len(s) != 1 || s[0].Seq != 4 {
		t.Errorf("after 3 = %+v", s)
	}
	if s, _ := m.Since(99, true); len(s) != 4 {
		t.Errorf("a number from before a restart gave %d samples", len(s))
	}
	c.step <- struct{}{}
	if nap := <-c.naps; nap != fastInterval {
		t.Errorf("fast viewers wait %v", nap)
	}
	//Nobody asks again: it measures on for a while, then stops and forgets
	for i := 0; ; i++ {
		c.step <- struct{}{}
		select {
		case <-c.naps:
		case <-time.After(300 * time.Millisecond):
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.running || len(m.samples) != 0 || i < 25 {
				t.Errorf("running %v, %d samples, after %d readings", m.running, len(m.samples), i)
			}
			return
		}
		if i > 200 {
			t.Fatal("it never stops")
		}
	}
}

func TestMonitorKeepsAMinute(t *testing.T) {
	m, _, c := fakeMonitor()
	m.Since(0, false)
	for i := 0; i < keepSamples+20; i++ {
		<-c.naps
		m.Since(0, false)
		c.step <- struct{}{}
	}
	<-c.naps
	s, _ := m.Since(0, false)
	if len(s) != keepSamples || s[len(s)-1].Seq != uint64(keepSamples+19) {
		t.Errorf("%d samples up to %d", len(s), s[len(s)-1].Seq)
	}
	if last, ok := m.Latest(); !ok || last.Seq != uint64(keepSamples+19) {
		t.Errorf("latest = %+v, %v", last, ok)
	}
}

func TestMonitorReportsErrors(t *testing.T) {
	m, src, c := fakeMonitor()
	src.fail = true
	m.Since(0, false)
	<-c.naps
	c.step <- struct{}{}
	<-c.naps
	if _, err := m.Since(0, false); err == nil {
		t.Error("the failed reading was not reported")
	}
}

func TestFactsAreKept(t *testing.T) {
	m, _, c := fakeMonitor()
	m.Facts()
	if f := m.Facts(); f.CPU.Cores != 1 {
		t.Error("read again at once")
	}
	c.at = c.at.Add(factsMaxAge + time.Second)
	if f := m.Facts(); f.CPU.Cores != 2 {
		t.Error("not read again later")
	}
}

func TestParseTopology(t *testing.T) {
	rec := func(kind uint32, body ...byte) []byte {
		b := make([]byte, 8, 8+len(body))
		binary.LittleEndian.PutUint32(b, kind)
		binary.LittleEndian.PutUint32(b[4:], uint32(8+len(body)))
		return append(b, body...)
	}
	var b []byte
	b = append(b, rec(0, 1, 2)...)
	b = append(b, rec(0, 1, 2)...)
	b = append(b, rec(3)...)
	b = append(b, rec(2, 1, 8, 64, 0, 0, 0x80, 0, 0)...) //32 KiB
	b = append(b, rec(2, 1, 8, 64, 0, 0, 0x80, 0, 0)...)
	b = append(b, rec(2, 2, 8, 64, 0, 0, 0, 8, 0)...)  //512 KiB
	b = append(b, rec(2, 3, 16, 64, 0, 0, 0, 0, 2)...) //32 MiB
	b = append(b, rec(2, 3)...)                        //too short to hold a size
	b = append(b, rec(77, 1, 2, 3)...)                 //unknown kind
	want := CPUFacts{Cores: 2, Sockets: 1, L1: 64 << 10, L2: 512 << 10, L3: 32 << 20}
	if got := parseTopology(b); got != want {
		t.Errorf("got %+v", got)
	}
	for cut := range b {
		parseTopology(b[:cut])
	}
	if got := parseTopology([]byte{0, 0, 0, 0, 0, 0, 0, 0, 1}); got != (CPUFacts{}) {
		t.Errorf("a record without a size gave %+v", got)
	}
}

func TestRAMFacts(t *testing.T) {
	got := ramFactsOf(&smbios.Info{Memory: []smbios.MemoryModule{
		{Slot: "A1"},
		{Slot: "A2", Size: 8 << 30, Type: "DDR4", FormFactor: "DIMM", Speed: 3200, Configured: 2667},
		{Slot: "B2", Size: 8 << 30, Type: "DDR4", FormFactor: "DIMM", Speed: 3000},
	}})
	want := RAMFacts{Installed: 16 << 30, Speed: 2667, Type: "DDR4", FormFactor: "DIMM", SlotsUsed: 2, Slots: 3}
	if got != want {
		t.Errorf("got %+v", got)
	}
}

func TestSortFacts(t *testing.T) {
	f := Facts{Disks: []DiskFact{{Name: "10"}, {Name: "2"}, {Name: "0"}}, Nets: []NetFact{{Name: "vpn", Kind: "other"}, {Name: "wlan0", Kind: "wifi"}, {Name: "eth1", Kind: "ethernet"}, {Name: "eth0", Kind: "ethernet"}, {Name: "wlan1", Kind: "wifi", Gateway: true}}}
	sortFacts(&f)
	if f.Disks[0].Name != "0" || f.Disks[2].Name != "10" || f.Nets[0].Name != "wlan1" || f.Nets[1].Name != "eth1" || f.Nets[4].Name != "vpn" {
		t.Errorf("got %+v", f)
	}
}

// The real host answers with something believable
func TestHost(t *testing.T) {
	src := hostSource()
	a, err := src.read()
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond)
	b, err := src.read()
	if err != nil {
		t.Fatal(err)
	}
	s, f := between(a, b), src.facts()
	t.Logf("%+v", s)
	t.Logf("%+v", f)
	if len(s.Cores) == 0 || s.CPU < 0 || s.CPU > 100 || s.Memory.Total == 0 || s.Memory.Used == 0 || s.Memory.Used > s.Memory.Total || s.Processes == 0 || s.Uptime == 0 {
		t.Errorf("sample = %+v", s)
	}
	if f.CPU.Logical != len(s.Cores) || f.CPU.Name == "" {
		t.Errorf("processor = %+v, %d cores measured", f.CPU, len(s.Cores))
	}
	for _, d := range f.Disks {
		if _, ok := s.Disks[d.ID]; !ok {
			t.Errorf("disk %s has no samples", d.ID)
		}
	}
	for _, n := range f.Nets {
		if _, ok := s.Nets[n.ID]; !ok {
			t.Errorf("adapter %s has no samples", n.ID)
		}
	}
}

func BenchmarkRead(b *testing.B) {
	src := hostSource()
	for i := 0; i < b.N; i++ {
		src.read()
	}
}
