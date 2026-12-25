package backend_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"syscall"
	"testing"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func TestFailureKinds(t *testing.T) {
	full, sector := syscall.ENOSPC, syscall.EIO
	if runtime.GOOS == "windows" {
		full, sector = syscall.Errno(112), syscall.Errno(23)
	}
	wrap := func(e error) error { return fmt.Errorf("x: %w", &os.PathError{Op: "write", Path: "a", Err: e}) }
	for _, c := range []struct {
		err        error
		full, disk bool
	}{
		{nil, false, false},
		{errors.New("no space left on device"), false, false},
		{wrap(full), true, false},
		{wrap(sector), false, true},
		{wrap(os.ErrPermission), false, false},
	} {
		if backend.IsNoSpace(c.err) != c.full || backend.IsDiskError(c.err) != c.disk {
			t.Errorf("%v: no space %v, disk error %v", c.err, backend.IsNoSpace(c.err), backend.IsDiskError(c.err))
		}
	}
}

func TestCheckWritable(t *testing.T) {
	ctx := context.Background()
	m := memory.New(memory.Options{})
	if err := backend.CheckWritable(ctx, m, "dir/test"); err != nil {
		t.Error(err)
	}
	if _, err := m.Stat(ctx, "dir/test"); !errors.Is(err, backend.ErrNotExist) {
		t.Errorf("the test object is still there: %v", err)
	}
	f := faulty.NewTree(m)
	f.Add(faulty.Rule{Op: faulty.OpPut})
	if err := backend.CheckWritable(ctx, f, "test"); err == nil {
		t.Error("a location that takes no writes passed")
	}
}
