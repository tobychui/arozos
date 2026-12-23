package threadtime

import (
	"errors"
	"runtime"
	"testing"
	"time"
)

func TestParseSchedstat(t *testing.T) {
	tests := []struct {
		in   string
		want time.Duration
		ok   bool
	}{
		{"1500000000 2000 31\n", 1500 * time.Millisecond, true},
		{"0 0 0", 0, true},
		{"", 0, false},
		{"abc 1 2", 0, false},
	}
	for _, tc := range tests {
		got, err := parseSchedstat(tc.in)
		if (err == nil) != tc.ok || got != tc.want {
			t.Errorf("parseSchedstat(%q) = %v, %v", tc.in, got, err)
		}
	}
}

func TestParseStat(t *testing.T) {
	tests := []struct {
		name, in string
		want     time.Duration
		ok       bool
	}{
		{"plain", "42 (arozos) R 1 1 1 0 -1 0 10 0 0 0 250 50 0 0 20 0 9 0 100", 3 * time.Second, true},
		{"name with brackets and spaces", "42 (a ) b) S 1 1 1 0 -1 0 10 0 0 0 1 2 0 0 20 0 9 0 100", 30 * time.Millisecond, true},
		{"short", "42 (x) R 1 2 3", 0, false},
		{"no name", "42 R 1 2 3", 0, false},
		{"not a number", "42 (x) R 1 1 1 0 -1 0 10 0 0 0 a 50 0 0", 0, false},
	}
	for _, tc := range tests {
		got, err := parseStat(tc.in)
		if (err == nil) != tc.ok || got != tc.want {
			t.Errorf("%s: %v, %v, want %v", tc.name, got, err, tc.want)
		}
	}
}

// A busy thread is seen from another one, and an idle one uses next to
// nothing over the same time
func TestThreadIsMeasuredFromOutside(t *testing.T) {
	type watched struct {
		th   *Thread
		err  error
		stop chan struct{}
		done chan struct{}
	}
	start := func(busy bool) watched {
		w := watched{stop: make(chan struct{}), done: make(chan struct{})}
		ready := make(chan struct{})
		go func() {
			defer close(w.done)
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			w.th, w.err = Current()
			close(ready)
			if w.err != nil {
				return
			}
			for {
				select {
				case <-w.stop:
					return
				default:
					if !busy {
						time.Sleep(5 * time.Millisecond)
					}
				}
			}
		}()
		<-ready
		return w
	}
	busy, idle := start(true), start(false)
	if errors.Is(busy.err, ErrUnsupported) {
		t.Skip(busy.err)
	}
	if busy.err != nil || idle.err != nil {
		t.Fatal(busy.err, idle.err)
	}
	time.Sleep(400 * time.Millisecond)
	b, err := busy.th.CPUTime()
	if err != nil {
		t.Fatal(err)
	}
	i, err := idle.th.CPUTime()
	if err != nil {
		t.Fatal(err)
	}
	close(busy.stop)
	close(idle.stop)
	<-busy.done
	<-idle.done
	busy.th.Close()
	idle.th.Close()
	if b < 100*time.Millisecond || i > b/2 {
		t.Errorf("busy thread used %v, idle thread %v over 400 ms", b, i)
	}
}
