package agi

import (
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/process"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/permission"
	user "imuslab.com/arozos/mod/user"
)

// fakeProcs drives a procSampler: each read returns the next frame, and the
// clock moves only when the sampler sleeps or a test advances it
type fakeProcs struct {
	frames      [][]procRecord
	reads       int
	staticAsked []procKey
	clock       time.Time
	slept       time.Duration
}

func (f *fakeProcs) sampler() *procSampler {
	return &procSampler{
		now:   func() time.Time { return f.clock },
		sleep: func(d time.Duration) { f.slept += d; f.clock = f.clock.Add(d) },
		read: func(need func(procKey) bool) ([]procRecord, error) {
			frame := f.frames[f.reads]
			f.reads++
			out := make([]procRecord, len(frame))
			for i, r := range frame {
				out[i] = r
				if need(r.key) {
					f.staticAsked = append(f.staticAsked, r.key)
				} else {
					out[i].static = nil
				}
			}
			return out, nil
		},
	}
}

func rec(pid int32, created int64, name string, cpuTime float64, rss uint64) procRecord {
	return procRecord{key: procKey{pid: pid, created: created}, static: &procStatic{name: name}, cpuTime: cpuTime, rss: rss}
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-6 }

func TestProcSamplerWarmsUp(t *testing.T) {
	start := time.UnixMilli(1_000_000)
	f := &fakeProcs{clock: start, frames: [][]procRecord{
		{rec(2, 1, "b", 1.0, 100), rec(1, 1, "a", 5.0, 300)},
		{rec(2, 1, "b", 1.2, 100), rec(1, 1, "a", 5.0, 300)},
	}}
	got, err := f.sampler().sample(1000)
	if err != nil {
		t.Fatal(err)
	}
	if f.reads != 2 || f.slept != sampleWarmup {
		t.Fatalf("reads %d slept %v, want 2 reads around one warm up", f.reads, f.slept)
	}
	if len(got) != 2 || got[0].PID != 1 || got[1].PID != 2 {
		t.Fatalf("not sorted by pid: %+v", got)
	}
	// 0.2 s of processor in 0.4 s is 50 %
	if !near(got[1].CPU, 50) || got[0].CPU != 0 {
		t.Errorf("cpu = %v, %v", got[0].CPU, got[1].CPU)
	}
	if got[0].Name != "a" || !near(got[0].Memory, 30) || got[0].Time != 5 {
		t.Errorf("process 1 = %+v", got[0])
	}
	if len(f.staticAsked) != 2 {
		t.Errorf("static parts read %d times, want once per process", len(f.staticAsked))
	}
}

func TestProcSamplerFollowsPreviousCall(t *testing.T) {
	start := time.UnixMilli(1_000_000)
	f := &fakeProcs{clock: start, frames: [][]procRecord{
		{rec(1, 1, "a", 1, 0)},
		{rec(1, 1, "a", 1, 0)},
		// two seconds later: a used 1 s; pid 2 is new, started 4 s before;
		// pid 1 survives, pid 3 too
		{rec(1, 1, "a", 2, 0), rec(2, start.UnixMilli()+400+2000-4000, "new", 1, 0)},
		// pid 1 ended and its pid was reused by another process
		{rec(1, 99, "reused", 0.5, 0)},
	}}
	s := f.sampler()
	if _, err := s.sample(0); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(2 * time.Second)
	got, err := s.sample(0)
	if err != nil {
		t.Fatal(err)
	}
	if f.reads != 3 || f.slept != sampleWarmup {
		t.Fatalf("a recent sample was not reused: reads %d", f.reads)
	}
	if !near(got[0].CPU, 50) {
		t.Errorf("cpu of a = %v, want 50", got[0].CPU)
	}
	if !near(got[1].CPU, 25) || got[1].Name != "new" {
		t.Errorf("new process = %+v, want 25 %% over its 4 s", got[1])
	}
	if got[0].Memory != 0 {
		t.Errorf("memory percent without a RAM total = %v", got[0].Memory)
	}

	f.clock = f.clock.Add(time.Second)
	got, err = s.sample(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "reused" || got[0].Started != 99 {
		t.Fatalf("reused pid = %+v", got)
	}
	if len(s.static) != 1 {
		t.Errorf("ended processes kept: %v", s.static)
	}
	if last := f.staticAsked[len(f.staticAsked)-1]; last != (procKey{1, 99}) {
		t.Errorf("static parts of the reused pid not read again: %v", f.staticAsked)
	}
}

func TestProcSamplerStaleSampleWarmsUpAgain(t *testing.T) {
	f := &fakeProcs{clock: time.UnixMilli(1_000_000), frames: [][]procRecord{
		{rec(1, 1, "a", 0, 0)}, {rec(1, 1, "a", 0, 0)},
		{rec(1, 1, "a", 9, 0)}, {rec(1, 1, "a", 9.2, 0)},
	}}
	s := f.sampler()
	if _, err := s.sample(0); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(sampleMaxAge + time.Second)
	got, err := s.sample(0)
	if err != nil {
		t.Fatal(err)
	}
	if f.reads != 4 || !near(got[0].CPU, 50) {
		t.Errorf("reads %d cpu %v, want a fresh 0.4 s measurement", f.reads, got[0].CPU)
	}
}

func TestCPUPercent(t *testing.T) {
	tests := []struct {
		prev, cur, elapsed, want float64
	}{
		{1, 2, 2, 50},
		{1, 5, 2, 200}, //two processors busy
		{2, 1, 2, 0},   //counter went back
		{1, 2, 0, 0},
		{1, 2, -1, 0},
	}
	for _, tc := range tests {
		if got := cpuPercent(tc.prev, tc.cur, tc.elapsed); !near(got, tc.want) {
			t.Errorf("cpuPercent(%v, %v, %v) = %v, want %v", tc.prev, tc.cur, tc.elapsed, got, tc.want)
		}
	}
}

func TestCPULoadBetween(t *testing.T) {
	a := cpu.TimesStat{User: 10, System: 5, Idle: 100, Iowait: 1, Nice: 1}
	b := cpu.TimesStat{User: 13, System: 6, Idle: 104, Iowait: 2, Nice: 1, Irq: 1}
	got := cpuLoadBetween(a, b)
	want := CPULoad{User: 30, System: 10, Idle: 40, IOWait: 10, Other: 10}
	if !near(got.User, want.User) || !near(got.System, want.System) || !near(got.Idle, want.Idle) ||
		!near(got.IOWait, want.IOWait) || !near(got.Other, want.Other) {
		t.Errorf("got %+v, want %+v", *got, want)
	}
	if got := cpuLoadBetween(b, b); got.Idle != 100 {
		t.Errorf("no time passed: %+v", *got)
	}
	if got := cpuLoadBetween(b, a); got.Idle != 100 || got.User != 0 {
		t.Errorf("counters went back: %+v", *got)
	}
}

func TestCPUSampler(t *testing.T) {
	clock := time.UnixMilli(5_000)
	readings := []cpu.TimesStat{{User: 0, Idle: 0}, {User: 1, Idle: 3}, {User: 3, Idle: 3}}
	n := 0
	s := &cpuSampler{
		now:   func() time.Time { return clock },
		sleep: func(d time.Duration) { clock = clock.Add(d) },
		read:  func() (cpu.TimesStat, error) { r := readings[n]; n++; return r, nil },
	}
	if got := s.sample(); got == nil || !near(got.User, 25) {
		t.Fatalf("first sample = %+v", got)
	}
	clock = clock.Add(time.Second)
	if got := s.sample(); got == nil || !near(got.User, 100) || n != 3 {
		t.Fatalf("second sample = %+v after %d reads", got, n)
	}
}

func TestStateLetter(t *testing.T) {
	tests := map[string]string{
		process.Running: "R", process.Sleep: "S", process.Blocked: "D", process.Wait: "D",
		process.Zombie: "Z", process.Stop: "T", process.Idle: "I", process.Lock: "L", "": "", "odd": "",
	}
	for in, want := range tests {
		if got := stateLetter(in); got != want {
			t.Errorf("stateLetter(%q) = %q, want %q", in, got, want)
		}
	}
}

// The real readers find this test process
func TestReadProcessesFindsSelf(t *testing.T) {
	recs, err := readProcesses(func(procKey) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	self := int32(os.Getpid())
	for _, r := range recs {
		if r.key.pid != self {
			continue
		}
		if r.static == nil || r.static.name == "" || r.static.ppid == 0 {
			t.Errorf("own process = %+v %+v", r, r.static)
		}
		if r.rss == 0 || r.key.created == 0 {
			t.Errorf("own memory %d, start %d", r.rss, r.key.created)
		}
		return
	}
	t.Fatalf("pid %d not among %d processes", self, len(recs))
}

func newSysinfoVM(t *testing.T, admin bool) *otto.Otto {
	t.Helper()
	u := &user.User{Username: "alice"}
	if admin {
		u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
	}
	vm := otto.New()
	minimalGateway().injectSysinfoLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm
}

func TestSysinfoProcessesNeedAdmin(t *testing.T) {
	vm := newSysinfoVM(t, false)
	if got := runCatching(t, vm, `sysinfo.getProcesses()`); got != "PermissionDenied: Permission Denied: getProcesses requires admin permission" {
		t.Errorf("non-admin getProcesses: %q", got)
	}
	// the load is no secret
	val, err := vm.Run(`JSON.stringify(sysinfo.getSystemLoad())`)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := val.ToString()
	var load SystemLoad
	if err := json.Unmarshal([]byte(s), &load); err != nil {
		t.Fatalf("%s: %v", s, err)
	}
	if load.Cores < 1 || load.Uptime == 0 {
		t.Errorf("load = %s", s)
	}
}

func TestSysinfoProcessesForAdmin(t *testing.T) {
	vm := newSysinfoVM(t, true)
	val, err := vm.Run(`(function () {
		var list = sysinfo.getProcesses(), self = null;
		for (var i = 0; i < list.length; i++) if (list[i].pid === ` + jsonText(os.Getpid()) + `) self = list[i];
		return JSON.stringify(self);
	})()`)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := val.ToString()
	var p ProcessInfo
	if err := json.Unmarshal([]byte(s), &p); err != nil || p.PID == 0 {
		t.Fatalf("own process not listed: %s %v", s, err)
	}
	if p.Name == "" || p.RSS == 0 || p.Memory <= 0 {
		t.Errorf("own process = %+v", p)
	}
}
