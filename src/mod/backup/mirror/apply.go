package mirror

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/internal/names"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/backup/source"
)

// maxTargetFailures in a row stop a run: the target is most likely gone.
const maxTargetFailures = 10

// ErrTargetFailing: so many writes to the target failed in a row that the
// run stopped. The journal keeps what was done; the next run resumes.
var ErrTargetFailing = errors.New("the target keeps failing")

type applier struct {
	ctx     context.Context
	tree    backend.Tree
	src     source.Source
	st      Settings
	runID   string
	now     time.Time
	order   scan.Order
	prec    time.Duration
	limiter *runner.Limiter
	rep     *runner.Reporter
	log     *errorLog
	counts  *Counts
	lk      *lock.Lock
	journal *journal
	modes   *runner.Modes

	results  []Entry
	written  []int // indexes into results of files this run wrote
	failures int   // target failures in a row
	asides   int   // files that waited for their new place
}

// sourceError marks errors that come from the source, not the target.
type sourceError struct{ err error }

func (e *sourceError) Error() string { return e.err.Error() }
func (e *sourceError) Unwrap() error { return e.err }

type sourceReader struct{ r io.Reader }

func (s *sourceReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if err != nil && err != io.EOF {
		err = &sourceError{err}
	}
	return n, err
}

func isSourceError(err error) bool {
	var se *sourceError
	return errors.As(err, &se) || errors.Is(err, backend.ErrSizeMismatch)
}

// targetFailed counts a failed write and stops the run after too many, but
// only when the target takes nothing any more: a folder full of names it
// cannot store must not keep the rest from being backed up.
func (a *applier) targetFailed(path, message string, err error) error {
	a.log.add(path, message, err)
	if a.ctx.Err() != nil {
		return a.ctx.Err()
	}
	if errors.Is(err, backend.ErrInvalidName) {
		return nil
	}
	a.failures++
	if a.failures >= maxTargetFailures {
		if !backend.IsNoSpace(err) && backend.CheckWritable(a.ctx, a.tree, ScratchDir+"/write-test") == nil {
			a.failures = 0
			return nil
		}
		return fmt.Errorf("%w: %d writes in a row failed, the last one with: %v", ErrTargetFailing, a.failures, err)
	}
	return nil
}

func (a *applier) fail(path, message string, err error) error {
	if isSourceError(err) {
		a.log.add(path, message, err)
		return a.ctx.Err()
	}
	return a.targetFailed(path, message, err)
}

func (a *applier) result(e Entry, wrote bool) {
	a.results = append(a.results, e)
	if wrote {
		a.written = append(a.written, len(a.results)-1)
	}
	a.failures = 0
	if err := a.journal.add(e); err != nil {
		a.rep.Warning(JournalDir, "could not write the journal; an interruption now means hashing again: "+err.Error())
	}
}

func (a *applier) recyclePath(p string) string {
	return RecycleDir + "/" + a.runID + "/" + p
}

// run carries out the actions: moves first (so a renamed folder does not
// cost a copy), then everything else in walk order.
func (a *applier) run(acts []action) error {
	total, bytes := int64(0), int64(0)
	for _, x := range acts {
		if x.kind != actNone {
			total++
		}
		if x.kind == actCopy || x.kind == actReplace || x.kind == actRepair {
			bytes += x.size
		}
	}
	a.rep.Start(backup.PhaseApply, total, bytes)
	defer a.rep.End()
	for pass := 0; pass < 2; pass++ {
		for i := range acts {
			x := &acts[i]
			if x.kind == actNone || (pass == 0) != (x.kind == actMove && x.waiting == "") {
				continue
			}
			if err := a.ctx.Err(); err != nil {
				return err
			}
			if err := a.lk.Check(); err != nil {
				return err
			}
			if err := a.do(x); err != nil {
				return err
			}
			if x.waiting != "" && pass == 0 {
				continue // done in the second pass
			}
			a.rep.Add(1, 0, x.path)
		}
	}
	return a.journal.flush()
}

func (a *applier) do(x *action) error {
	switch x.kind {
	case actCopy:
		e, err := a.copyFile(x)
		if err != nil {
			return a.fail(x.src, "could not copy the file", err)
		}
		a.counts.Copied++
		a.result(e, true)
	case actReplace:
		return a.replace(x)
	case actRepair:
		e, err := a.copyFile(x)
		if err != nil {
			a.keep(x)
			return a.fail(x.src, "could not repair the damaged copy", err)
		}
		a.counts.Repaired++
		a.result(e, true)
	case actRemove:
		if err := a.discard(x.path); err != nil {
			a.keep(x)
			return a.targetFailed(x.path, "could not remove the file from the target", err)
		}
		a.counts.Removed++
		a.failures = 0
	case actRemoveDir:
		err := a.tree.RemoveDir(a.ctx, x.path)
		switch {
		case err == nil:
			a.counts.DirsRemoved++
		case errors.Is(err, backend.ErrNotEmpty), errors.Is(err, backend.ErrNotExist):
		default:
			a.rep.Warning(x.path, "could not remove the empty folder: "+err.Error())
		}
	case actMkdir:
		if err := a.tree.MkdirAll(a.ctx, x.path); err != nil {
			return a.targetFailed(x.path, "could not create the folder", err)
		}
		a.modes.Set(a.ctx, x.path, x.mode)
		a.counts.DirsCreated++
	case actAdopt:
		h, ent, err := a.hashFile(x.src, x.size)
		if err != nil {
			a.log.add(x.src, "could not record the file", err)
			return a.ctx.Err()
		}
		a.counts.Adopted++
		a.result(Entry{Path: x.path, Size: x.size, ModTime: x.mtime, Hash: h, Entropy: ent, Checked: a.now}, false)
	case actRehash:
		e := x.old
		e.Checked = a.now
		a.counts.Unchanged++
		a.result(e, false)
	case actKeep:
		a.keep(x)
	case actMode:
		if a.modes.Set(a.ctx, x.path, x.mode) {
			a.counts.Permissions++
		}
	case actMove:
		return a.move(x)
	case actCaseFix:
		if err := a.caseFix(x.from, x.path); err != nil {
			a.rep.Warning(x.path, "could not change the case of the name on the target: "+err.Error())
		}
	}
	return nil
}

// keep records the old entry of a file that stays as it was.
func (a *applier) keep(x *action) {
	if !x.hasOld {
		return
	}
	e := x.old
	if x.from != "" {
		e.Path = x.from
	}
	a.result(e, false)
}

// discard takes a file off the target: into the recycle area, or deleted.
func (a *applier) discard(p string) error {
	if a.st.RecycleDays > 0 {
		return a.tree.Rename(a.ctx, p, a.recyclePath(p))
	}
	return a.tree.Delete(a.ctx, p)
}

func (a *applier) replace(x *action) error {
	keepBoth := a.st.Mode == ModeSync && a.st.Overwrite == OverwriteKeepBoth
	var aside string // where the old copy went
	switch {
	case keepBoth:
		aside = a.keptName(x)
		if aside == "" {
			aside = a.recyclePath(x.from) // no free name: fall back to the recycle area
		}
	case a.st.RecycleDays > 0:
		aside = a.recyclePath(x.from)
	}
	if aside != "" {
		if err := a.tree.Rename(a.ctx, x.from, aside); err != nil {
			a.keep(x)
			return a.targetFailed(x.from, "could not set the old copy aside", err)
		}
	}
	e, err := a.copyFile(x)
	if err != nil {
		if aside != "" {
			if rerr := a.tree.Rename(context.WithoutCancel(a.ctx), aside, x.from); rerr != nil {
				a.log.add(x.from, "the old copy could not be put back; it is in "+aside, rerr)
				return a.fail(x.src, "could not copy the changed file", err)
			}
		}
		a.keep(x)
		return a.fail(x.src, "could not copy the changed file", err)
	}
	if x.rules.has(guard.RuleBitRot) {
		a.rep.Warning(x.src, "copied a file whose content changed without a new size or time, as the guard decision allowed")
	}
	a.counts.Replaced++
	a.result(e, true)
	if keepBoth && !strings.HasPrefix(aside, RecycleDir+"/") {
		kept := Entry{Path: aside, Size: x.osize, ModTime: x.omtime, Entropy: -1, Kept: true}
		if x.hasOld {
			kept.Hash, kept.Entropy, kept.Checked = x.old.Hash, x.old.Entropy, x.old.Checked
		}
		a.counts.KeptVersions++
		a.result(kept, false)
	}
	return nil
}

// keptName finds a free "name (YYYY-MM-DD).ext" next to the file, after the
// date the old copy was last modified. It is free on the target and on the
// source, so a later copy cannot overwrite it.
func (a *applier) keptName(x *action) string {
	dir, base := parentDir(x.from), path.Base(x.from)
	date := x.omtime.UTC().Format("2006-01-02")
	srcDir := parentDir(x.src)
	for i := 1; i < 100; i++ {
		tag := " (" + date + ")"
		if i > 1 {
			tag = fmt.Sprintf(" (%s %d)", date, i)
		}
		name := names.Tagged(base, tag)
		if _, err := a.tree.Stat(a.ctx, join(dir, name)); !errors.Is(err, backend.ErrNotExist) {
			continue
		}
		if _, err := a.src.Stat(a.ctx, join(srcDir, name)); !errors.Is(err, source.ErrNotExist) {
			continue
		}
		return join(dir, name)
	}
	return ""
}

// move renames a file on the target. The old copy goes only once the new
// one is there.
func (a *applier) move(x *action) error {
	at := x.from // where the old copy is
	if x.waiting != "" {
		at = x.waiting
	}
	if err := a.tree.Rename(a.ctx, at, x.path); err == nil {
		at = x.path
		if err := a.tree.SetModTime(a.ctx, x.path, x.mtime); err == nil {
			a.modes.Set(a.ctx, x.path, x.mode)
			e := x.old
			e.Path, e.ModTime, e.Size = x.path, x.mtime, x.size
			a.counts.Moved++
			a.result(e, true)
			return nil
		}
	} else if x.waiting == "" && a.blocked(x.path) {
		// A folder became a file of this name, or the other way round, and
		// what is there goes in the second pass. Until then the file waits
		// where it is not in the way itself.
		a.asides++
		aside := fmt.Sprintf("%s/move-%s-%d", ScratchDir, a.runID, a.asides)
		if err := a.tree.Rename(a.ctx, x.from, aside); err == nil {
			x.waiting = aside
			return nil
		}
	}
	// The move did not work: copy the new file, then take the old one away.
	e, err := a.copyFile(x)
	if err != nil {
		if at == x.waiting {
			at = a.putBack(x)
		}
		if at != "" {
			x.from = at
			a.keep(x)
		}
		return a.fail(x.src, "could not copy the file", err)
	}
	a.counts.Copied++
	a.result(e, true)
	switch at {
	case x.path:
	case x.waiting:
		if err := a.tree.Delete(a.ctx, x.waiting); err != nil {
			a.rep.Warning(x.waiting, "could not remove a temporary copy: "+err.Error())
		}
	default:
		if err := a.discard(x.from); err != nil {
			a.keep(x)
			return a.targetFailed(x.from, "could not remove the file from the target", err)
		}
		a.counts.Removed++
	}
	return nil
}

// putBack returns a waiting file to its place, or puts it in the recycle
// area when something else is there now. It returns the place when the file
// is back.
func (a *applier) putBack(x *action) string {
	ctx := context.WithoutCancel(a.ctx)
	if a.tree.Rename(ctx, x.waiting, x.from) == nil {
		return x.from
	}
	aside := a.recyclePath(x.from)
	if err := a.tree.Rename(ctx, x.waiting, aside); err != nil {
		aside = x.waiting
	}
	a.rep.Warning(x.from, "the old copy could not be put back; it is in "+aside)
	return ""
}

// blocked reports whether a folder is at p, or a file where a folder above p
// belongs.
func (a *applier) blocked(p string) bool {
	if info, err := a.tree.Stat(a.ctx, p); err == nil {
		return info.IsDir
	}
	for d := parentDir(p); d != ""; d = parentDir(d) {
		if info, err := a.tree.Stat(a.ctx, d); err == nil {
			return !info.IsDir
		}
	}
	return false
}

// caseFix renames a file to the source's spelling on a target that ignores
// case, through a scratch name, since a direct rename may do nothing there.
func (a *applier) caseFix(from, to string) error {
	tmp := ScratchDir + "/case-" + backup.NewRunID(a.now)
	if err := a.tree.Rename(a.ctx, from, tmp); err != nil {
		return err
	}
	if err := a.tree.Rename(a.ctx, tmp, to); err != nil {
		if rerr := a.tree.Rename(context.WithoutCancel(a.ctx), tmp, from); rerr != nil {
			return fmt.Errorf("%v; the file is now at %s", err, tmp)
		}
		return err
	}
	return nil
}

// sampler keeps the first guard.SampleSize bytes written to it.
type sampler struct{ buf []byte }

func (s *sampler) Write(p []byte) (int, error) {
	if room := guard.SampleSize - len(s.buf); room > 0 {
		if len(p) < room {
			room = len(p)
		}
		s.buf = append(s.buf, p[:room]...)
	}
	return len(p), nil
}

func (s *sampler) entropy() float64 {
	if len(s.buf) < guard.MinSample {
		return -1 // too little to judge later changes by
	}
	return guard.Entropy(s.buf)
}

// countingReader reports bytes to the progress counters.
type countingReader struct {
	r    io.Reader
	rep  *runner.Reporter
	path string
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 {
		c.rep.Add(0, int64(n), c.path)
	}
	return n, err
}

// copyFile copies the source file of an action to the target and returns its
// entry.
func (a *applier) copyFile(x *action) (Entry, error) {
	src, dst, size, mtime := x.src, x.path, x.size, x.mtime
	rc, err := a.src.Open(a.ctx, src)
	if err != nil {
		return Entry{}, &sourceError{err}
	}
	defer rc.Close()
	h := sha256.New()
	s := &sampler{}
	var r io.Reader = &sourceReader{rc}
	r = io.TeeReader(io.TeeReader(r, h), s)
	r = a.limiter.Reader(a.ctx, r)
	r = &countingReader{r: r, rep: a.rep, path: src}
	if err := a.tree.Put(a.ctx, dst, r, size); err != nil {
		if errors.Is(err, backend.ErrSizeMismatch) {
			return Entry{}, &sourceError{fmt.Errorf("it changed while it was being copied; the next run copies it again")}
		}
		return Entry{}, err
	}
	a.modes.Set(a.ctx, dst, x.mode)
	// The time the scan saw: if the file changed during the copy, the next
	// run sees a newer time on the source and copies it again.
	if err := a.tree.SetModTime(a.ctx, dst, mtime); err != nil {
		return Entry{}, err
	}
	a.counts.BytesCopied += size
	return Entry{Path: dst, Size: size, ModTime: mtime, Hash: hex.EncodeToString(h.Sum(nil)), Entropy: s.entropy(), Checked: a.now}, nil
}

// hashFile reads a source file for its hash and entropy.
func (a *applier) hashFile(src string, size int64) (string, float64, error) {
	rc, err := a.src.Open(a.ctx, src)
	if err != nil {
		return "", 0, err
	}
	defer rc.Close()
	h := sha256.New()
	s := &sampler{}
	n, err := io.Copy(io.MultiWriter(h, s), backend.ContextReader(a.ctx, &countingReader{r: rc, rep: a.rep, path: src}))
	if err != nil {
		return "", 0, err
	}
	if n != size {
		return "", 0, fmt.Errorf("it changed while it was being read")
	}
	return hex.EncodeToString(h.Sum(nil)), s.entropy(), nil
}

// verify is the Verify phase: every file this run wrote is checked on the
// target, by size and time, or by content with ReadBack. A file that
// fails loses its entry (wrong size or time: the next run copies it again)
// or is marked damaged (wrong content: the next run repairs it).
func (a *applier) verify() {
	var bytes int64
	if a.st.ReadBack {
		for _, i := range a.written {
			bytes += a.results[i].Size
		}
	}
	a.rep.Start(backup.PhaseVerify, int64(len(a.written)), bytes)
	defer a.rep.End()
	for _, i := range a.written {
		if a.ctx.Err() != nil {
			return
		}
		e := &a.results[i]
		info, err := a.tree.Stat(a.ctx, e.Path)
		if err != nil || info.IsDir || info.Size != e.Size || !sameTime(info.ModTime, e.ModTime, a.prec) {
			a.log.add(e.Path, "the copy on the target is not what was written", err)
			e.Path = "" // dropped from the hash list
			continue
		}
		if a.st.ReadBack {
			h, err := hashTarget(a.ctx, a.tree, e.Path, a.rep)
			if err != nil || h != e.Hash {
				a.log.add(e.Path, "the copy on the target does not read back correctly; the next run copies it again", err)
				e.Damaged = true
			}
		}
		a.rep.Add(1, 0, e.Path)
	}
}

func hashTarget(ctx context.Context, tree backend.Tree, name string, rep *runner.Reporter) (string, error) {
	rc, err := tree.Get(ctx, name, 0, -1)
	if err != nil {
		return "", err
	}
	defer rc.Close()
	h := sha256.New()
	var r io.Reader = rc
	if rep != nil {
		r = &countingReader{r: rc, rep: rep, path: name}
	}
	if _, err := io.Copy(h, backend.ContextReader(ctx, r)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// journal saves a run's entries on the target as it goes, so an interrupted
// run's work is not hashed again.
type journal struct {
	ctx   context.Context
	tree  backend.Tree
	runID string
	order scan.Order
	off   bool // dry runs keep no journal

	seq  int
	buf  []Entry
	last time.Time
}

const (
	journalBatch = 1000
	journalEvery = 30 * time.Second
)

func (j *journal) add(e Entry) error {
	if j.off {
		return nil
	}
	j.buf = append(j.buf, e)
	if j.last.IsZero() {
		j.last = time.Now()
	}
	if len(j.buf) >= journalBatch || time.Since(j.last) >= journalEvery {
		return j.flush()
	}
	return nil
}

func (j *journal) flush() error {
	if j.off || len(j.buf) == 0 {
		return nil
	}
	var b bytes.Buffer
	w, err := newListWriter(&b, listHeader{Format: journalFormat, Run: j.runID, Created: time.Now().UTC()}, false, j.order)
	if err != nil {
		return err
	}
	for _, e := range j.buf {
		if err := w.Add(e); err != nil {
			return err
		}
	}
	if err := w.Close(); err != nil {
		return err
	}
	name := fmt.Sprintf("%s/%s-%06d.jsonl.gz", JournalDir, j.runID, j.seq)
	if err := j.tree.Put(j.ctx, name, &b, int64(b.Len())); err != nil {
		return err
	}
	j.seq++
	j.buf = j.buf[:0]
	j.last = time.Now()
	return nil
}
