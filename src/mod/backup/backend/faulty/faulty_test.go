package faulty

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/local"
)

func newFaulty(t *testing.T) *Tree {
	inner, err := local.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { inner.Close() })
	return NewTree(inner)
}

// With no rules the wrapper must be invisible.
func TestConformanceWithoutRules(t *testing.T) {
	backendtest.RunTree(t, func(t *testing.T) backend.Tree { return newFaulty(t) })
}

func putString(ctx context.Context, s backend.Store, name, data string) error {
	return s.Put(ctx, name, strings.NewReader(data), int64(len(data)))
}

func TestNthCallFails(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	tree.Add(Rule{Op: OpPut, Nth: 2})
	if err := putString(ctx, tree, "a", "1"); err != nil {
		t.Fatalf("first Put: %v", err)
	}
	if err := putString(ctx, tree, "b", "2"); !errors.Is(err, ErrInjected) {
		t.Fatalf("second Put = %v, want ErrInjected", err)
	}
	if err := putString(ctx, tree, "c", "3"); err != nil {
		t.Fatalf("third Put: %v", err)
	}
	if _, err := tree.Stat(ctx, "b"); !errors.Is(err, backend.ErrNotExist) {
		t.Fatalf("failed Put left an object: %v", err)
	}
	calls := tree.Calls()
	want := []Call{{OpPut, "a", false}, {OpPut, "b", true}, {OpPut, "c", false}, {OpStat, "b", false}}
	if len(calls) != len(want) {
		t.Fatalf("Calls() = %+v, want %+v", calls, want)
	}
	for i := range want {
		if calls[i] != want[i] {
			t.Errorf("call %d = %+v, want %+v", i, calls[i], want[i])
		}
	}
}

func TestEveryMatchingCallWithOwnError(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	boom := errors.New("disk full")
	tree.Add(Rule{Op: OpPut, Err: boom, Match: func(name string) bool { return strings.HasPrefix(name, "data/") }})
	for i := 0; i < 3; i++ {
		if err := putString(ctx, tree, "data/x", "x"); !errors.Is(err, boom) {
			t.Fatalf("Put %d into data/ = %v, want the rule's error", i, err)
		}
	}
	if err := putString(ctx, tree, "index/x", "x"); err != nil {
		t.Fatalf("Put outside data/: %v", err)
	}
}

func TestCutAfterLeavesNothing(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	if err := putString(ctx, tree, "obj", "previous"); err != nil {
		t.Fatal(err)
	}
	tree.Add(Rule{Op: OpPut, CutAfter: 3})
	data := bytes.Repeat([]byte("z"), 100)
	err := tree.Put(ctx, "obj", bytes.NewReader(data), int64(len(data)))
	if !errors.Is(err, ErrInjected) {
		t.Fatalf("cut Put = %v, want ErrInjected", err)
	}
	rc, err := tree.Get(ctx, "obj", 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(rc)
	rc.Close()
	if string(got) != "previous" {
		t.Fatalf("after a cut upload the object reads %q, want the previous content", got)
	}
}

func TestCorruptFlipsOneBit(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	data := bytes.Repeat([]byte{0x40}, 50000)
	if err := tree.Put(ctx, "rot", bytes.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
	tree.Add(Rule{Op: OpGet, Corrupt: true, CorruptAt: 40000})
	rc, err := tree.Get(ctx, "rot", 0, -1)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(rc)
	rc.Close()
	if err != nil {
		t.Fatal(err)
	}
	diffs := 0
	for i := range got {
		if got[i] != data[i] {
			diffs++
			if i != 40000 || got[i] != 0x41 {
				t.Errorf("byte %d = %#x", i, got[i])
			}
		}
	}
	if diffs != 1 {
		t.Fatalf("%d bytes differ, want exactly 1", diffs)
	}
}

func TestDelayHonoursContext(t *testing.T) {
	tree := newFaulty(t)
	tree.Add(Rule{Op: OpStat, Delay: time.Hour})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := tree.Stat(ctx, "x"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("delayed Stat = %v, want DeadlineExceeded", err)
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("delay ignored the context")
	}
}

func TestPureDelayGoesThrough(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	if err := putString(ctx, tree, "slow", "ok"); err != nil {
		t.Fatal(err)
	}
	tree.Add(Rule{Op: OpStat, Delay: time.Millisecond})
	if _, err := tree.Stat(ctx, "slow"); err != nil {
		t.Fatalf("delayed Stat: %v", err)
	}
}

func TestTreeOpsAndReset(t *testing.T) {
	ctx := context.Background()
	tree := newFaulty(t)
	for _, op := range []Op{OpMkdirAll, OpRename, OpSetModTime, OpReadDir, OpRemoveDir, OpDelete, OpList} {
		tree.Add(Rule{Op: op})
	}
	checks := map[Op]error{
		OpMkdirAll:   tree.MkdirAll(ctx, "d"),
		OpRename:     tree.Rename(ctx, "a", "b"),
		OpSetModTime: tree.SetModTime(ctx, "a", time.Now()),
		OpReadDir:    readDirErr(tree.ReadDir(ctx, "")),
		OpRemoveDir:  tree.RemoveDir(ctx, "d"),
		OpDelete:     tree.Delete(ctx, "a"),
		OpList:       tree.List(ctx, "", func(backend.Info) error { return nil }),
	}
	for op, err := range checks {
		if !errors.Is(err, ErrInjected) {
			t.Errorf("%s = %v, want ErrInjected", op, err)
		}
	}
	tree.Reset()
	if len(tree.Calls()) != 0 {
		t.Fatalf("Reset kept calls")
	}
	if err := tree.MkdirAll(ctx, "d"); err != nil {
		t.Fatalf("MkdirAll after Reset: %v", err)
	}
}

func readDirErr(_ []backend.Info, err error) error {
	return err
}

func TestCapabilitiesOverride(t *testing.T) {
	tree := newFaulty(t)
	if tree.Capabilities().ModTimePrecision == 0 {
		t.Fatalf("inner capabilities not passed through")
	}
	tree.SetCapabilities(func(c backend.Capabilities) backend.Capabilities {
		c.CaseInsensitive = true
		c.ModTimePrecision = time.Minute
		return c
	})
	if c := tree.Capabilities(); !c.CaseInsensitive || c.ModTimePrecision != time.Minute {
		t.Fatalf("override ignored: %+v", c)
	}
}
