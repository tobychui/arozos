package repo

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"sort"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
)

// A copy of a repository is the same repository in another place: the same
// id, keys, packs, index and snapshots, object for object, so the same
// passphrase opens it, the command restores from it, and each copy can
// repair the other (RepairOptions.From). Copy brings one up to date.

// ErrOtherBackup: the folder for a copy holds another backup.
var ErrOtherBackup = errors.New("the folder holds another backup")

// errDamagedObject: an object of the original does not match its name.
var errDamagedObject = errors.New("does not match its name")

// copyDirs are the folders a copy holds, in the order they are copied:
// whatever an object refers to is there before it. Removing runs the
// other way. Locks, trash and temporary objects stay where they are.
var copyDirs = []string{keysDir, dataDir, backup.MetaDir + "/recovery/", indexDir, snapshotDir, pinDir}

// CopyOptions tune Copy.
type CopyOptions struct {
	// Check reads every object of the copy and compares it with the
	// original, writing again whatever differs. Without it an object of
	// the same name and size counts as copied.
	Check bool
	// DeletePercent is the share of the copy's snapshots one run may
	// remove (0 is 20). A copy that would remove more, and more than
	// three, removes nothing: the original may have been emptied by
	// mistake or by malware, and the copy is what is left.
	DeletePercent float64
}

// CopyResult says what Copy did.
type CopyResult struct {
	Objects int64 `json:"objects"` // objects of the original
	Bytes   int64 `json:"bytes"`   // their size
	Copied  int64 `json:"copied"`  // objects written to the copy
	Written int64 `json:"written"` // bytes written to the copy
	Checked int64 `json:"checked"` // objects of the copy read by Check
	Fixed   int64 `json:"fixed"`   // of those, written again
	Removed int64 `json:"removed"` // objects removed from the copy
	// Damaged are objects of the original that do not match their name or
	// cannot be read.
	// They are not copied; a good one already in the copy stays.
	Damaged []string `json:"damaged,omitempty"`
	// Held is the number of snapshots the original no longer has that
	// the copy kept, because removing them would pass DeletePercent.
	Held      int `json:"held,omitempty"`
	Snapshots int `json:"snapshots"` // in the copy afterwards
	// Created is set when this run made the copy.
	Created bool `json:"created,omitempty"`
}

// Copy makes to a copy of the repository in from, or brings the copy that
// is there up to date. from is only read; to is locked for the run. A
// folder that holds no backup must be empty.
func Copy(ctx context.Context, from, to backend.Store, opts *backup.Options, co CopyOptions) (*CopyResult, error) {
	src, err := Open(ctx, from)
	if err != nil {
		return nil, err
	}
	res := &CopyResult{}
	dst, err := backup.ReadManifest(ctx, to)
	switch {
	case err == nil && (dst.Kind != backup.KindRepository || dst.ID != src.ID()):
		return nil, fmt.Errorf("%w (%s %s), not a copy of this one", ErrOtherBackup, dst.Kind, dst.ID)
	case err == nil:
	case errors.Is(err, backup.ErrNotABackup):
		name, ferr := firstOther(ctx, to)
		if ferr != nil && !errors.Is(ferr, backend.ErrNotExist) {
			return nil, ferr
		}
		if name != "" {
			return nil, fmt.Errorf("%w: %s", ErrNotEmpty, name)
		}
		res.Created = true
	default:
		return nil, err
	}

	lo := lock.Options{Op: "copy", Host: opts.HostName(), Clock: opts.Now}
	if opts != nil {
		lo.Settle = opts.LockWait
	}
	l, err := lock.Acquire(ctx, to, lo)
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))
	if tc, ok := to.(backend.TempCleaner); ok {
		if _, err := tc.CleanTemp(ctx, 24*time.Hour); err != nil {
			opts.Log().Warn("could not remove leftovers of an interrupted run", "err", err)
		}
	}
	var limit int64
	if opts != nil {
		limit = opts.Limit
	}
	c := &copier{ctx: ctx, from: from, to: to, opts: co, res: res, lock: l, rep: runner.New(opts, ""), lim: runner.NewLimiter(limit)}
	return res, c.run()
}

type copier struct {
	ctx      context.Context
	from, to backend.Store
	opts     CopyOptions
	res      *CopyResult
	lock     *lock.Lock
	rep      *runner.Reporter
	lim      *runner.Limiter

	have map[string]int64 // objects of the copy: name to size
	keys int              // good key files of the original
}

func (c *copier) run() error {
	c.have = map[string]int64{}
	// The manifest first: from then on the folder is a (still empty) copy,
	// which a run that was stopped can go on with.
	if c.res.Created {
		if err := c.copyObject(backup.ManifestName, -1, false); err != nil {
			return fmt.Errorf("the backup could not be started in the folder: %w", err)
		}
		if err := c.copyObject(backup.MetaDir+"/README.txt", -1, false); err != nil && !errors.Is(err, backend.ErrNotExist) {
			c.rep.Warning("", "the README of the backup could not be copied")
		}
	}

	type object struct {
		name string
		size int64
	}
	var all []object
	want := map[string]bool{}
	for _, dir := range copyDirs {
		var objs []object
		err := c.from.List(c.ctx, dir, func(i backend.Info) error {
			objs = append(objs, object{i.Name, i.Size})
			return nil
		})
		if err != nil {
			return fmt.Errorf("the original backup cannot be listed: %w", err)
		}
		// Sorted, so a run that stops leaves a prefix behind and reports
		// progress the same way each time.
		sort.Slice(objs, func(a, b int) bool { return objs[a].name < objs[b].name })
		for _, o := range objs {
			want[o.name] = true
			c.res.Objects++
			c.res.Bytes += o.size
		}
		all = append(all, objs...)
	}
	for _, dir := range copyDirs {
		err := c.to.List(c.ctx, dir, func(i backend.Info) error {
			c.have[i.Name] = i.Size
			return nil
		})
		if err != nil {
			return fmt.Errorf("the copy cannot be listed: %w", err)
		}
	}

	c.rep.Start(backup.PhaseApply, c.res.Objects, c.res.Bytes)
	for _, o := range all {
		if err := c.ctx.Err(); err != nil {
			return err
		}
		if err := c.lock.Check(); err != nil {
			return err
		}
		if err := c.bring(o.name, o.size); err != nil {
			return err
		}
		c.rep.Add(1, o.size, o.name)
	}
	c.rep.End()

	// The manifest changes only when settings do (never, so far), and
	// is rewritten whole like any other object.
	if !c.res.Created {
		if err := c.sameSmall(backup.ManifestName); err != nil {
			return err
		}
	}
	if err := c.remove(want); err != nil {
		return err
	}
	return c.to.List(c.ctx, snapshotDir, func(i backend.Info) error {
		if _, ok := idFromName(i.Name, ".snap"); ok {
			c.res.Snapshots++
		}
		return nil
	})
}

// addressed reports whether an object is named by the SHA-256 of its
// bytes, and the name's hash.
func addressed(name string) (string, bool) {
	for _, d := range []struct{ dir, ext string }{{keysDir, ".key"}, {dataDir, ".pack"}, {indexDir, ".idx"}, {snapshotDir, ".snap"}} {
		if strings.HasPrefix(name, d.dir) {
			id, ok := idFromName(name, d.ext)
			if !ok || name != objectName(d.dir, d.ext, id) {
				return "", false
			}
			return id.String(), true
		}
	}
	return "", false
}

// bring makes one object of the copy match the original.
func (c *copier) bring(name string, size int64) error {
	sum, named := addressed(name)
	have, there := c.have[name]
	switch {
	case !there || have != size:
	case !c.opts.Check:
		if strings.HasPrefix(name, keysDir) && named {
			c.keys++
		}
		return nil
	default:
		ok, err := c.copyMatches(name, sum, named)
		if err != nil {
			return err
		}
		c.res.Checked++
		if ok {
			if strings.HasPrefix(name, keysDir) && named {
				c.keys++
			}
			return nil
		}
		c.res.Fixed++
	}
	err := c.copyObject(name, size, named)
	switch {
	case err == nil:
		if strings.HasPrefix(name, keysDir) && named {
			c.keys++
		}
		return nil
	case errors.Is(err, errDamagedObject):
		c.res.Damaged = append(c.res.Damaged, name)
		msg := "damaged in the original backup, so it was not copied; repair the original"
		if there && have == size {
			msg = "damaged in the original backup; the copy still has it intact, so a repair of the original can take it from there"
		}
		c.rep.Warning(name, msg)
		return nil
	case errors.Is(err, backend.ErrNotExist):
		return nil // removed from the original while the copy ran
	}
	var ue *unreadableError
	if errors.As(err, &ue) && c.reachable(c.from) {
		// A bad sector under one object must not keep everything after it
		// out of the copy.
		c.res.Damaged = append(c.res.Damaged, name)
		c.rep.Warning(name, "cannot be read in the original backup, so it was not copied; repair the original ("+ue.Error()+")")
		return nil
	}
	return fmt.Errorf("%s could not be copied: %w", name, err)
}

// unreadableError marks a failure to read the original.
type unreadableError struct{ err error }

func (e *unreadableError) Error() string { return e.err.Error() }
func (e *unreadableError) Unwrap() error { return e.err }

// reachable tells a location with an unreadable object from one that is gone.
func (c *copier) reachable(s backend.Store) bool {
	_, err := hashOf(c.ctx, s, backup.ManifestName)
	return err == nil
}

// copyMatches reads the copy's object and reports whether it holds what
// the original does.
func (c *copier) copyMatches(name, sum string, named bool) (bool, error) {
	got, err := hashOf(c.ctx, c.to, name)
	if errors.Is(err, backend.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		if c.ctx.Err() == nil && c.reachable(c.to) {
			return false, nil // written again
		}
		return false, fmt.Errorf("%s of the copy cannot be read: %w", name, err)
	}
	if named {
		return got == sum, nil
	}
	orig, err := hashOf(c.ctx, c.from, name)
	if err != nil {
		return true, nil // gone or unreadable in the original: keep the copy's
	}
	return got == orig, nil
}

// sameSmall writes a small object of the original again when the copy's
// differs.
func (c *copier) sameSmall(name string) error {
	ok, err := c.copyMatches(name, "", false)
	if err != nil || ok {
		return err
	}
	return c.copyObject(name, -1, false)
}

func hashOf(ctx context.Context, s backend.Store, name string) (string, error) {
	rc, err := s.Get(ctx, name, 0, -1)
	if err != nil {
		return "", err
	}
	defer rc.Close()
	h := sha256.New()
	if _, err := io.Copy(h, rc); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// copyObject copies one object. A content-addressed object is checked
// against its name as it streams: one that does not match fails the Put,
// so the copy never stores it.
func (c *copier) copyObject(name string, size int64, named bool) error {
	rc, err := c.from.Get(c.ctx, name, 0, -1)
	if errors.Is(err, backend.ErrNotExist) {
		return err
	}
	if err != nil {
		return &unreadableError{err}
	}
	defer rc.Close()
	src := &originalReader{r: rc}
	var r io.Reader = src
	if named {
		sum, _ := addressed(name)
		r = &checkedReader{r: src, h: sha256.New(), want: sum}
	}
	n := &countingReader{r: c.lim.Reader(c.ctx, r)}
	if err := c.to.Put(c.ctx, name, n, size); err != nil {
		if cr, ok := r.(*checkedReader); ok && cr.bad {
			return errDamagedObject
		}
		if src.err != nil && c.ctx.Err() == nil {
			return &unreadableError{src.err}
		}
		return err
	}
	c.res.Written += n.n
	if inCopyDirs(name) {
		c.res.Copied++
		c.have[name] = n.n
	}
	return nil
}

// inCopyDirs reports whether an object is one Copy lists and may remove.
func inCopyDirs(name string) bool {
	for _, d := range copyDirs {
		if strings.HasPrefix(name, d) {
			return true
		}
	}
	return false
}

// remove takes out of the copy what the original no longer has, unless
// that would remove too many snapshots at once.
func (c *copier) remove(want map[string]bool) error {
	var gone []string
	snaps, goneSnaps := 0, 0
	for name := range c.have {
		isSnap := strings.HasPrefix(name, snapshotDir)
		if isSnap {
			snaps++
		}
		if !want[name] {
			gone = append(gone, name)
			if isSnap {
				goneSnaps++
			}
		}
	}
	if len(gone) == 0 {
		return nil
	}
	if err := c.lock.Check(); err != nil {
		return err
	}
	pct := c.opts.DeletePercent
	if pct <= 0 {
		pct = 20
	}
	if goneSnaps > 3 && float64(goneSnaps) > pct*float64(snaps)/100 {
		c.res.Held = goneSnaps
		c.rep.Warning("", fmt.Sprintf("the original no longer has %d of the %d snapshots in the copy; the copy keeps them all until the original is checked", goneSnaps, snaps))
		return nil
	}
	rank := func(name string) int {
		for i, d := range copyDirs {
			if strings.HasPrefix(name, d) {
				return i
			}
		}
		return 0
	}
	sort.Slice(gone, func(a, b int) bool {
		ra, rb := rank(gone[a]), rank(gone[b])
		if ra != rb {
			return ra > rb
		}
		return gone[a] < gone[b]
	})
	for _, name := range gone {
		// Keys go only once the original's own keys made it across, so a
		// copy is never left without a way to open it.
		if strings.HasPrefix(name, keysDir) && c.keys == 0 {
			continue
		}
		if err := c.to.Delete(c.ctx, name); err != nil {
			return fmt.Errorf("%s could not be removed from the copy: %w", name, err)
		}
		c.res.Removed++
	}
	return nil
}

// originalReader remembers that reading the original failed.
type originalReader struct {
	r   io.Reader
	err error
}

func (o *originalReader) Read(p []byte) (int, error) {
	n, err := o.r.Read(p)
	if err != nil && err != io.EOF {
		o.err = err
	}
	return n, err
}

// checkedReader fails at the end of a stream whose SHA-256 is not want.
type checkedReader struct {
	r    io.Reader
	h    hash.Hash
	want string
	bad  bool
}

func (cr *checkedReader) Read(p []byte) (int, error) {
	n, err := cr.r.Read(p)
	cr.h.Write(p[:n])
	if err == io.EOF && hex.EncodeToString(cr.h.Sum(nil)) != cr.want {
		cr.bad = true
		return n, errDamagedObject
	}
	return n, err
}

type countingReader struct {
	r io.Reader
	n int64
}

func (cr *countingReader) Read(p []byte) (int, error) {
	n, err := cr.r.Read(p)
	cr.n += int64(n)
	return n, err
}
