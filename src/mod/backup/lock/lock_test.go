package lock

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func quick(op string) Options {
	return Options{Op: op, Host: "test", Settle: time.Millisecond}
}

func TestAcquireRelease(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	l, err := Acquire(ctx, s, quick("mirror"))
	if err != nil {
		t.Fatal(err)
	}
	locks, err := List(ctx, s)
	if err != nil || len(locks) != 1 || locks[0].Op != "mirror" || locks[0].Host != "test" || locks[0].ID != l.Info().ID {
		t.Fatalf("List = %+v, %v", locks, err)
	}
	if err := l.Check(); err != nil {
		t.Fatal(err)
	}

	_, err = Acquire(ctx, s, quick("verify"))
	var held *HeldError
	if !errors.Is(err, ErrLocked) || !errors.As(err, &held) || held.Holder.Op != "mirror" {
		t.Fatalf("second Acquire = %v, want ErrLocked naming the holder", err)
	}
	if locks, _ := List(ctx, s); len(locks) != 1 {
		t.Fatalf("the refused run left a lock behind: %+v", locks)
	}

	if err := l.Release(ctx); err != nil {
		t.Fatal(err)
	}
	if err := l.Release(ctx); err != nil {
		t.Fatalf("second Release = %v", err)
	}
	if locks, _ := List(ctx, s); len(locks) != 0 {
		t.Fatalf("lock left after Release: %+v", locks)
	}
	l2, err := Acquire(ctx, s, quick("verify"))
	if err != nil {
		t.Fatalf("Acquire after Release = %v", err)
	}
	l2.Release(ctx)
}

func TestExpiredLockIsIgnored(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	now := time.Now().UTC()
	stale := Info{ID: "00000000000000aa", Op: "mirror", Host: "dead", Started: now.Add(-time.Hour), Expires: now.Add(-time.Minute)}
	if err := write(ctx, s, stale); err != nil {
		t.Fatal(err)
	}
	l, err := Acquire(ctx, s, quick("mirror"))
	if err != nil {
		t.Fatalf("Acquire over an expired lock = %v", err)
	}
	defer l.Release(ctx)

	n, err := Break(ctx, s, time.Now(), false)
	if err != nil || n != 1 {
		t.Fatalf("Break(expired) = %d, %v", n, err)
	}
	if locks, _ := List(ctx, s); len(locks) != 1 || locks[0].ID != l.Info().ID {
		t.Fatalf("Break removed a live lock: %+v", locks)
	}
	n, err = Break(ctx, s, time.Now(), true)
	if err != nil || n != 1 {
		t.Fatalf("Break(all) = %d, %v", n, err)
	}
}

// Two runs that write their locks at the same moment agree on one winner.
func TestRace(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	const n = 8
	var wg sync.WaitGroup
	results := make([]error, n)
	locks := make([]*Lock, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			locks[i], results[i] = Acquire(ctx, s, Options{Op: "race", Host: "test", Settle: 100 * time.Millisecond})
		}(i)
	}
	wg.Wait()
	won := 0
	for i, err := range results {
		if err == nil {
			won++
			locks[i].Release(ctx)
		} else if !errors.Is(err, ErrLocked) {
			t.Errorf("run %d: %v", i, err)
		}
	}
	if won != 1 {
		t.Fatalf("%d runs got the lock, want exactly 1", won)
	}
	if left, _ := List(ctx, s); len(left) != 0 {
		t.Fatalf("locks left behind: %+v", left)
	}
}

func TestDamagedLocksAreSkipped(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	for name, data := range map[string]string{
		Dir + "/00000000000000bb.json": "{not json",
		Dir + "/00000000000000cc.json": `{"id":"00000000000000dd","started":"2030-01-01T00:00:00Z","expires":"2999-01-01T00:00:00Z"}`,
		Dir + "/README.json":           `{}`,
		Dir + "/00000000000000ee.json": string(bytes.Repeat([]byte(" "), maxLockSize+1)),
	} {
		if err := s.Put(ctx, name, bytes.NewReader([]byte(data)), int64(len(data))); err != nil {
			t.Fatal(err)
		}
	}
	locks, err := List(ctx, s)
	if err != nil || len(locks) != 0 {
		t.Fatalf("List = %+v, %v, want damaged locks skipped", locks, err)
	}
	l, err := Acquire(ctx, s, quick("x"))
	if err != nil {
		t.Fatal(err)
	}
	l.Release(ctx)
}

func TestRefresh(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	opts := quick("long")
	opts.TTL = 90 * time.Millisecond
	l, err := Acquire(ctx, s, opts)
	if err != nil {
		t.Fatal(err)
	}
	first := l.Info().Expires
	time.Sleep(200 * time.Millisecond)
	if !l.Info().Expires.After(first) {
		t.Fatalf("lock was not renewed")
	}
	if _, err := Acquire(ctx, s, quick("other")); !errors.Is(err, ErrLocked) {
		t.Fatalf("a renewed lock must still hold: %v", err)
	}
	l.Release(ctx)
}

func TestBrokenLockIsNoticed(t *testing.T) {
	ctx := context.Background()
	s := memory.New(memory.Options{})
	opts := quick("long")
	opts.TTL = 60 * time.Millisecond
	l, err := Acquire(ctx, s, opts)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := Break(ctx, s, time.Now(), true); n != 1 || err != nil {
		t.Fatalf("Break = %d, %v", n, err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for l.Check() == nil && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if err := l.Check(); err == nil || !strings.Contains(err.Error(), "removed") {
		t.Fatalf("Check after the lock was broken = %v", err)
	}
	if locks, _ := List(ctx, s); len(locks) != 0 {
		t.Fatalf("the holder wrote its broken lock back: %+v", locks)
	}
	l.Release(ctx)
}

func TestLostLock(t *testing.T) {
	ctx := context.Background()
	f := faulty.NewStore(memory.New(memory.Options{}))
	opts := quick("long")
	opts.TTL = 60 * time.Millisecond
	l, err := Acquire(ctx, f, opts)
	if err != nil {
		t.Fatal(err)
	}
	f.Add(faulty.Rule{Op: faulty.OpPut, Err: errors.New("disk gone")})
	deadline := time.Now().Add(2 * time.Second)
	for l.Check() == nil && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if err := l.Check(); err == nil {
		t.Fatalf("Check did not report a lock that could not be renewed")
	}
	f.Reset()
	l.Release(ctx)
}

func TestCanceledWhileSettling(t *testing.T) {
	s := memory.New(memory.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	_, err := Acquire(ctx, s, Options{Settle: time.Minute})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Acquire = %v, want canceled", err)
	}
	if locks, _ := List(context.Background(), s); len(locks) != 0 {
		t.Fatalf("canceled Acquire left a lock: %+v", locks)
	}
	var _ backend.Store = s
}
