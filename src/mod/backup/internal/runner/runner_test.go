package runner

import (
	"bytes"
	"context"
	"errors"
	"io"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
)

func TestReporterEvents(t *testing.T) {
	var mu sync.Mutex
	var got []backup.Event
	fixed := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	opts := &backup.Options{
		Events: func(e backup.Event) {
			mu.Lock()
			got = append(got, e)
			mu.Unlock()
		},
		Clock: func() time.Time { return fixed },
	}
	r := New(opts, "run")
	r.Start(backup.PhaseApply, 10, -1)
	r.Add(1, 100, "a")
	r.FileError("b", "could not copy", errors.New("boom"))
	r.Warning("c", "careful")
	r.lastSent = time.Time{} // make the next progress event due
	r.Add(2, 50, "d")
	r.End()

	kinds := []backup.EventKind{
		backup.EventPhaseStart, backup.EventFileError, backup.EventWarning,
		backup.EventProgress, backup.EventPhaseEnd,
	}
	if len(got) != len(kinds) {
		t.Fatalf("got %d events: %+v", len(got), got)
	}
	for i, k := range kinds {
		if got[i].Kind != k || got[i].Phase != backup.PhaseApply || !got[i].Time.Equal(fixed) {
			t.Errorf("event %d = %+v, want kind %s", i, got[i], k)
		}
	}
	if p := got[3].Progress; p.FilesDone != 3 || p.BytesDone != 150 || p.FilesTotal != 10 || p.BytesTotal != -1 {
		t.Errorf("progress = %+v", p)
	}
	if got[1].Path != "b" || got[1].Err == nil || got[1].Message != "could not copy" {
		t.Errorf("file error event = %+v", got[1])
	}
	if p := r.Progress(); p.FilesDone != 3 {
		t.Errorf("Progress() = %+v", p)
	}
}

func TestReporterWithoutCallbacks(t *testing.T) {
	r := New(nil, "run")
	r.Start(backup.PhaseScan, -1, -1)
	r.Add(1, 1, "x")
	r.FileError("x", "m", nil)
	r.Warning("x", "m")
	r.Info("hello", "k", 1)
	r.End()
}

func TestLimiterNil(t *testing.T) {
	if NewLimiter(0) != nil || NewLimiter(-5) != nil {
		t.Fatalf("no limit must give a nil limiter")
	}
	var l *Limiter
	src := bytes.NewReader([]byte("abc"))
	if l.Reader(context.Background(), src) != src {
		t.Fatalf("a nil limiter must not wrap")
	}
	if err := l.Wait(context.Background(), 1<<30); err != nil {
		t.Fatal(err)
	}
}

func TestLimiterRate(t *testing.T) {
	l := NewLimiter(64 << 10) // 64 KiB/s with a 32 KiB burst
	clock := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	l.now = func() time.Time { return clock }
	l.last = clock
	var slept time.Duration
	l.sleep = func(ctx context.Context, d time.Duration) error {
		slept += d
		clock = clock.Add(d)
		return nil
	}
	data := make([]byte, 160<<10)
	n, err := io.Copy(io.Discard, l.Reader(context.Background(), bytes.NewReader(data)))
	if err != nil || n != int64(len(data)) {
		t.Fatalf("copy = %d, %v", n, err)
	}
	// 160 KiB at 64 KiB/s after a 32 KiB burst needs about 2 seconds of waiting.
	if slept < 1900*time.Millisecond || slept > 2100*time.Millisecond {
		t.Fatalf("waited %v, want about 2s", slept)
	}
}

func TestLimiterCanceled(t *testing.T) {
	l := NewLimiter(1024)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := l.Wait(ctx, 1<<20); !errors.Is(err, context.Canceled) {
		t.Fatalf("Wait on a canceled context = %v", err)
	}
}
