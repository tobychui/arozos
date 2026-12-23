package procinfo

import (
	"math"
	"os"
	"testing"
	"time"
)

// fakeProcs drives a Sampler: each read returns the next frame, and the
// clock moves only when the sampler sleeps or a test advances it
type fakeProcs struct {
	frames      [][]procRecord
	reads       int
	staticAsked []procKey
	clock       time.Time
	slept       time.Duration
}

func (f *fakeProcs) sampler() *Sampler {
	return &Sampler{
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
	got, err := f.sampler().Sample(1000)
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
	if _, err := s.Sample(0); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(2 * time.Second)
	got, err := s.Sample(0)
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
	got, err = s.Sample(0)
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
	if _, err := s.Sample(0); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(sampleMaxAge + time.Second)
	got, err := s.Sample(0)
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
