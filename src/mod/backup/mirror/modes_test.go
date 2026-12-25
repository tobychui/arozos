package mirror

import (
	"io/fs"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/faulty"
	"imuslab.com/arozos/mod/backup/backend/memory"
)

func modeEnv(t *testing.T, st Settings, keeps bool) *env {
	e := newEnv(t, st, memory.Options{Permissions: keeps})
	e.srcMem = memory.New(memory.Options{Permissions: true})
	e.src.tree = e.srcMem
	return e
}

func (e *env) chmod(p string, m fs.FileMode) {
	e.t.Helper()
	if err := e.srcMem.SetMode(e.ctx, p, m); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) wantMode(what, p string, want fs.FileMode) {
	e.t.Helper()
	if info, err := e.mem.Stat(e.ctx, p); err != nil || info.Mode != want {
		e.t.Errorf("%s: %s has mode %o, %v; want %o", what, p, info.Mode, err, want)
	}
}

func TestPermissionsFollowTheSource(t *testing.T) {
	st := DefaultSettings(ModeMirror)
	e := modeEnv(t, st, true)
	e.write("bin/run.sh", "#!/bin/sh")
	e.write("bin/notes.txt", "notes")
	e.write("secret.key", "key")
	e.chmod("bin", 0o750)
	e.chmod("bin/run.sh", 0o777)
	e.chmod("bin/notes.txt", 0o644)
	e.mustRun(StatusOK)
	e.wantMode("first run", "bin", 0o750)
	e.wantMode("first run", "bin/run.sh", 0o775) // others never get write access
	e.wantMode("first run", "bin/notes.txt", 0o644)
	e.wantMode("first run", "secret.key", 0o600)

	quiet := func(what string) {
		t.Helper()
		if c := e.mustRun(StatusOK).Counts; c.Permissions != 0 || c.Unchanged != 3 || c.Copied+c.Replaced+c.Moved != 0 {
			t.Errorf("%s: a run with nothing to do did %+v", what, c)
		}
	}
	quiet("first run")

	// The bits alone changed: no file is copied, and the guard has no say.
	e.chmod("bin/run.sh", 0o700)
	e.chmod("bin", 0o555) // the target's folder has to stay writable
	e.now = e.now.Add(1)
	r, err := e.target.Run(e.ctx, e.src, e.opts, RunOptions{DryRun: true})
	if err != nil || r.Counts.Permissions != 2 || r.Counts.Unchanged != 3 {
		t.Errorf("dry run: %+v, %v", r.Counts, err)
	}
	e.wantMode("dry run", "bin/run.sh", 0o775)
	if c := e.mustRun(StatusOK).Counts; c.Permissions != 2 || c.Unchanged != 3 || c.BytesCopied != 0 || c.Replaced != 0 {
		t.Errorf("changed bits: %+v", c)
	}
	e.wantMode("changed bits", "bin/run.sh", 0o700)
	e.wantMode("changed bits", "bin", 0o755)
	quiet("changed bits")

	// A changed and a renamed file carry theirs along.
	e.write("bin/run.sh", "#!/bin/sh\necho 2")
	e.chmod("bin/run.sh", 0o711)
	e.remove("bin/notes.txt")
	e.write("readme.txt", "notes")
	e.chmod("readme.txt", 0o640)
	if c := e.mustRun(StatusOK).Counts; c.Replaced != 1 || c.Moved != 1 || c.Permissions != 0 {
		t.Errorf("changed and renamed: %+v", c)
	}
	e.wantMode("changed", "bin/run.sh", 0o711)
	e.wantMode("renamed", "readme.txt", 0o640)
	quiet("changed and renamed")

	// The old version in the recycle area still has its own.
	runs, err := e.target.RecycleRuns(e.ctx)
	if err != nil || len(runs) != 1 {
		t.Fatalf("recycle runs %+v, %v", runs, err)
	}
	out := memory.New(memory.Options{Permissions: true})
	if res, err := e.target.RecycleRestore(e.ctx, runs[0].Run, out, RestoreOptions{}, e.opts); err != nil || res.Restored != 1 {
		t.Fatalf("recycle restore: %+v, %v", res, err)
	}
	if info, err := out.Stat(e.ctx, "bin/run.sh"); err != nil || info.Mode != 0o700 {
		t.Errorf("out of the recycle area: %+v, %v", info, err)
	}

	// A second copy of the mirror, and a repair that fetches from it.
	second := memory.New(memory.Options{Permissions: true})
	st.RecycleDays = 0
	tg, err := Create(e.ctx, second, st, CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tg.Run(e.ctx, e.target.Source(), e.opts, RunOptions{}); err != nil {
		t.Fatal(err)
	}
	if info, err := second.Stat(e.ctx, "bin/run.sh"); err != nil || info.Mode != 0o711 {
		t.Errorf("second copy: %+v, %v", info, err)
	}
	if err := e.mem.Delete(e.ctx, "bin/run.sh"); err != nil {
		t.Fatal(err)
	}
	if r := e.repair(RepairOptions{Share: 1, From: second}); r.Fetched != 1 {
		t.Fatalf("repair: %+v", r)
	}
	e.wantMode("repaired", "bin/run.sh", 0o711)
	quiet("repaired")
	if n := len(e.warnings()); n != 0 {
		t.Errorf("%d warnings", n)
	}
}

// A mirror made before permissions were kept catches up without copying.
func TestPermissionsOfAnOlderMirror(t *testing.T) {
	e := modeEnv(t, DefaultSettings(ModeSync), true)
	e.write("run.sh", "#!/bin/sh")
	e.mustRun(StatusOK)
	e.chmod("run.sh", 0o755)
	if err := e.mem.SetMode(e.ctx, "run.sh", 0o664); err != nil {
		t.Fatal(err)
	}
	if c := e.mustRun(StatusOK).Counts; c.Permissions != 1 || c.BytesCopied != 0 || c.Unchanged != 1 {
		t.Errorf("counts %+v", c)
	}
	e.wantMode("caught up", "run.sh", 0o755)
}

func TestPermissionsNobodyKeeps(t *testing.T) {
	// A target without permission bits, such as a USB stick.
	e := modeEnv(t, DefaultSettings(ModeMirror), false)
	e.write("run.sh", "#!/bin/sh")
	e.chmod("run.sh", 0o755)
	e.mustRun(StatusOK)
	if c := e.mustRun(StatusOK).Counts; c.Permissions != 0 || c.Unchanged != 1 || len(e.warnings()) != 0 {
		t.Errorf("target without bits: %+v, %d warnings", c, len(e.warnings()))
	}

	// A source without them leaves the target's alone.
	e = newEnv(t, DefaultSettings(ModeMirror), memory.Options{Permissions: true})
	e.src.noModes = true
	e.write("run.sh", "#!/bin/sh")
	e.mustRun(StatusOK)
	if err := e.mem.SetMode(e.ctx, "run.sh", 0o750); err != nil {
		t.Fatal(err)
	}
	if c := e.mustRun(StatusOK).Counts; c.Permissions != 0 || c.Unchanged != 1 {
		t.Errorf("source without bits: %+v", c)
	}
	e.wantMode("source without bits", "run.sh", 0o750)
}

// A disk that refuses costs the bits, not the files.
func TestPermissionsRefused(t *testing.T) {
	e := modeEnv(t, DefaultSettings(ModeMirror), true)
	bad := faulty.NewTree(e.mem)
	bad.Add(faulty.Rule{Op: faulty.OpSetMode})
	tg, err := Open(e.ctx, bad)
	if err != nil {
		t.Fatal(err)
	}
	e.target = tg
	for _, p := range []string{"a.sh", "b.sh", "c.sh"} {
		e.write(p, p)
		e.chmod(p, 0o755)
	}
	if c := e.mustRun(StatusOK).Counts; c.Copied != 3 || c.Failed != 0 || len(e.warnings()) != 1 {
		t.Errorf("first run: %+v, %d warnings", c, len(e.warnings()))
	}
	if c := e.mustRun(StatusOK).Counts; c.Permissions != 0 || c.Unchanged != 3 || c.Copied+c.Replaced != 0 {
		t.Errorf("second run: %+v", c)
	}
}
