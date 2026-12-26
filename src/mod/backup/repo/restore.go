package repo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/names"
	"imuslab.com/arozos/mod/backup/internal/perms"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/repo/pack"
	"imuslab.com/arozos/mod/backup/scan"
)

// Conflict is what a restore does when the destination already has a
// different file of the same name.
type Conflict string

// The conflict policies.
const (
	KeepBoth  Conflict = "keepBoth"  // restore under a new name, "name (YYYY-MM-DD).ext"
	Overwrite Conflict = "overwrite" // replace the file there
	Skip      Conflict = "skip"      // leave the file there alone
)

// RestoreOptions say what to restore and where.
type RestoreOptions struct {
	// Paths inside the snapshot; empty restores everything.
	Paths []string
	// Base is a folder of the snapshot dropped from the front of every
	// path: with Base "Photos", "Photos/2026/a.jpg" lands at "2026/a.jpg".
	// A file named by Paths whose path equals Base lands by its own name.
	Base string
	// To is the folder inside the destination; "" is its top.
	To string
	// Conflict defaults to KeepBoth.
	Conflict Conflict
}

// RestoreResult counts what a restore did.
type RestoreResult struct {
	Files     int64       `json:"files"`
	Dirs      int64       `json:"dirs"`
	Bytes     int64       `json:"bytes"`
	Unchanged int64       `json:"unchanged"` // already there with the same content
	Skipped   int64       `json:"skipped"`   // different file there, left alone (Skip)
	Renamed   int64       `json:"renamed"`   // restored under a new name (KeepBoth)
	Links     int64       `json:"links"`     // symbolic links, which a destination cannot hold
	Errors    []FileError `json:"errors,omitempty"`
}

type restorer struct {
	r    *Repository
	dst  backend.Tree
	ro   RestoreOptions
	rep  *runner.Reporter
	lim  *runner.Limiter
	prec time.Duration
	perm *runner.Modes
	to   string // the folder restored into
	res  RestoreResult
}

func (rs *restorer) fileError(p, message string, err error) {
	if len(rs.res.Errors) < MaxErrors {
		fe := FileError{Path: p, Message: message}
		if err != nil {
			fe.Err = err.Error()
		}
		rs.res.Errors = append(rs.res.Errors, fe)
	}
	rs.rep.FileError(p, message, err)
}

// Restore copies files of a snapshot into dst. Files already there with
// the same size, time and content are left as they are; other files of the
// same name are handled by ro.Conflict. Errors on single files and folders
// are collected and the restore goes on.
//
// What it writes gets the permission bits of the snapshot where dst keeps
// them (perms.ForCopy has the exceptions). With Overwrite, so do files and
// folders that were already there.
func (r *Repository) Restore(ctx context.Context, s *Snapshot, dst backend.Tree, opts *backup.Options, ro RestoreOptions) (*RestoreResult, error) {
	if _, err := r.getCodec(); err != nil {
		return nil, err
	}
	if ro.Conflict == "" {
		ro.Conflict = KeepBoth
	}
	if ro.Conflict != KeepBoth && ro.Conflict != Overwrite && ro.Conflict != Skip {
		return nil, fmt.Errorf("unknown conflict policy %q", ro.Conflict)
	}
	base, err := CleanPath(ro.Base)
	if err != nil {
		return nil, err
	}
	to := strings.Trim(ro.To, "/")
	if err := backend.ValidDir(to); err != nil {
		return nil, fmt.Errorf("the destination folder %q is not allowed: %w", ro.To, err)
	}
	paths := ro.Paths
	if len(paths) == 0 {
		paths = []string{base}
	}
	type item struct {
		src, dst string
		node     *Node
	}
	rs := &restorer{
		r: r, dst: dst, ro: ro,
		rep:  runner.New(opts, backup.NewRunID(opts.Now())),
		lim:  runner.NewLimiter(opts.Limit),
		prec: dst.Capabilities().ModTimePrecision,
		to:   to,
	}
	rs.perm = runner.NewModes(dst, rs.rep)
	var items []item
	var files, size int64
	for _, p := range paths {
		cp, err := CleanPath(p)
		if err != nil {
			return nil, err
		}
		rel := cp
		if base != "" {
			if cp != base && !strings.HasPrefix(cp, base+"/") {
				return nil, fmt.Errorf("%q is not inside %q", cp, base)
			}
			rel = strings.TrimPrefix(strings.TrimPrefix(cp, base), "/")
		}
		n, err := r.Lookup(ctx, s, cp)
		if errors.Is(err, backup.ErrCorrupt) && len(paths) > 1 {
			rs.fileError(cp, "it cannot be read from the backup", err)
			continue
		}
		if err != nil {
			return nil, err
		}
		if rel == "" && n.Type != TypeDir {
			rel = baseName(cp)
		}
		items = append(items, item{src: cp, dst: strings.TrimSuffix(joinPath(to, rel), "/"), node: n})
		if n.Type == TypeDir {
			if err := r.countTree(ctx, *n.Subtree, &files, &size); err != nil {
				return nil, err
			}
		} else if n.Type == TypeFile {
			files++
			size += n.Size
		}
	}
	rs.rep.Start(backup.PhaseApply, files, size)
	defer rs.rep.End()
	twins := twinFinder{}
	for _, it := range items {
		if err := rs.node(ctx, it.src, it.dst, it.node, twins.seen(it.dst)); err != nil {
			return &rs.res, err
		}
	}
	return &rs.res, nil
}

// countTree adds up the files below a tree. A folder that cannot be read
// counts nothing: the restore reports it.
func (r *Repository) countTree(ctx context.Context, id pack.ID, files, size *int64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	t, err := r.LoadTree(ctx, id)
	if err != nil {
		return ctx.Err()
	}
	for i := range t.Nodes {
		switch c := &t.Nodes[i]; c.Type {
		case TypeFile:
			*files++
			*size += c.Size
		case TypeDir:
			if err := r.countTree(ctx, *c.Subtree, files, size); err != nil {
				return err
			}
		}
	}
	return nil
}

// twinFinder finds names that differ only in letter case, which are the
// same name on many destinations.
type twinFinder map[string]bool

func (f twinFinder) seen(name string) bool {
	k := scan.Fold(name)
	was := f[k]
	f[k] = true
	return was
}

// taken reports whether what is at dst is not dst but its twin, restored
// before it under a name in other letter case.
func (rs *restorer) taken(ctx context.Context, dst string) bool {
	dir, _ := path.Split(dst)
	entries, err := rs.dst.ReadDir(ctx, strings.TrimSuffix(dir, "/"))
	if err != nil {
		return false
	}
	for _, e := range entries {
		if e.Name == dst {
			return false
		}
	}
	return true
}

// node restores one node; it returns only errors that stop the restore.
// twin is set when a name in other letter case was restored before it.
func (rs *restorer) node(ctx context.Context, src, dst string, n *Node, twin bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	switch n.Type {
	case TypeSymlink:
		rs.res.Links++
		rs.rep.Warning(src, "symbolic links are not restored; it pointed to "+n.Target)
		return nil
	case TypeFile:
		rs.file(ctx, src, dst, n, twin)
		return ctx.Err()
	}
	if dst != "" {
		target, ok := rs.dirTarget(ctx, src, dst, n, twin)
		if !ok {
			return ctx.Err()
		}
		dst = target
		setMode := rs.perm.Active() && rs.setsDirMode(ctx, dst)
		if err := rs.dst.MkdirAll(ctx, dst); err != nil {
			rs.fileError(src, "the folder cannot be created", err)
			return ctx.Err()
		}
		if setMode {
			rs.setMode(ctx, dst, n)
		}
		rs.res.Dirs++
	}
	t, err := rs.r.LoadTree(ctx, *n.Subtree)
	if err != nil {
		rs.fileError(src, "the folder cannot be read from the backup", err)
		return ctx.Err()
	}
	twins := twinFinder{}
	for i := range t.Nodes {
		c := &t.Nodes[i]
		if err := rs.node(ctx, joinPath(src, c.Name), joinPath(dst, c.Name), c, twins.seen(c.Name)); err != nil {
			return err
		}
	}
	if dst != "" && !n.ModTime.IsZero() && rs.prec > 0 {
		if err := rs.dst.SetModTime(ctx, dst, n.ModTime); err != nil {
			rs.rep.Warning(src, "the folder's time could not be set")
		}
	}
	return nil
}

// setMode gives a restored file or folder the permission bits of the backup.
func (rs *restorer) setMode(ctx context.Context, dst string, n *Node) {
	rs.perm.Set(ctx, dst, perms.ForCopy(fs.FileMode(n.Mode), n.Type == TypeDir))
}

// setsDirMode tells whether the folder about to be made at dst gets the
// permissions of the backup: a new one does. One that is there has the
// permissions its owner wants, unless the restore is to overwrite things; the
// folder the user picked to restore into is never changed.
func (rs *restorer) setsDirMode(ctx context.Context, dst string) bool {
	if rs.ro.Conflict == Overwrite && dst != rs.to {
		return true
	}
	_, err := rs.dst.Stat(ctx, dst)
	return errors.Is(err, backend.ErrNotExist)
}

// dirTarget decides where a folder goes when a file is in its way.
func (rs *restorer) dirTarget(ctx context.Context, src, dst string, n *Node, twin bool) (string, bool) {
	info, err := rs.dst.Stat(ctx, dst)
	twin = twin && err == nil && rs.taken(ctx, dst)
	if err != nil || info.IsDir && !twin {
		return dst, true
	}
	switch {
	case twin, rs.ro.Conflict == KeepBoth:
		name, err := rs.freeName(ctx, dst, n.ModTime)
		if err != nil {
			rs.fileError(src, "no free name was found next to the file in the way", err)
			return "", false
		}
		rs.res.Renamed++
		return name, true
	case rs.ro.Conflict == Skip:
		rs.res.Skipped++
		return "", false
	}
	rs.fileError(src, "a file of the same name is in the way of this folder", nil)
	return "", false
}

func (rs *restorer) sameTime(a, b time.Time) bool {
	d := a.Sub(b)
	if d < 0 {
		d = -d
	}
	return rs.prec > 0 && d <= rs.prec
}

// sameContent compares a file at the destination with the backup, by the
// ids of its chunks, so nothing but the file is read.
func (rs *restorer) sameContent(ctx context.Context, dst string, n *Node) bool {
	codec, err := rs.r.getCodec()
	if err != nil {
		return false
	}
	idx, err := rs.r.index(ctx)
	if err != nil {
		return false
	}
	rc, err := rs.dst.Get(ctx, dst, 0, -1)
	if err != nil {
		return false
	}
	defer rc.Close()
	var buf []byte
	for _, id := range n.Content {
		loc, ok := idx.Lookup(id)
		if !ok || ctx.Err() != nil {
			return false
		}
		if int(loc.Length) > cap(buf) {
			buf = make([]byte, loc.Length)
		}
		buf = buf[:loc.Length]
		if _, err := io.ReadFull(rc, buf); err != nil || pack.ID(codec.ID(buf)) != id {
			return false
		}
	}
	n1, err := io.ReadFull(rc, make([]byte, 1))
	return n1 == 0 && err == io.EOF
}

func (rs *restorer) file(ctx context.Context, src, dst string, n *Node, twin bool) {
	info, err := rs.dst.Stat(ctx, dst)
	twin = twin && err == nil && rs.taken(ctx, dst)
	same := false
	if err == nil && !twin && !info.IsDir && info.Size == n.Size && rs.sameTime(info.ModTime, n.ModTime) {
		if same = rs.sameContent(ctx, dst, n); !same && ctx.Err() == nil {
			rs.rep.Warning(src, "the file at the destination has the same size and date but other content, so it may be damaged")
		}
	}
	switch {
	case errors.Is(err, backend.ErrNotExist):
	case err != nil:
		rs.fileError(src, "the destination cannot be checked", err)
		rs.rep.Add(1, n.Size, src)
		return
	case same:
		if rs.ro.Conflict == Overwrite {
			rs.setMode(ctx, dst, n)
		}
		rs.res.Unchanged++
		rs.rep.Add(1, n.Size, src)
		return
	case rs.ro.Conflict == Skip && !twin:
		rs.res.Skipped++
		rs.rep.Add(1, n.Size, src)
		return
	case rs.ro.Conflict == KeepBoth || twin || info.IsDir:
		if rs.ro.Conflict == Overwrite && !twin {
			rs.fileError(src, "a folder of the same name is in the way of this file", nil)
			rs.rep.Add(1, n.Size, src)
			return
		}
		name, err := rs.freeName(ctx, dst, n.ModTime)
		if err != nil {
			rs.fileError(src, "no free name was found next to the file in the way", err)
			rs.rep.Add(1, n.Size, src)
			return
		}
		dst = name
		rs.res.Renamed++
	}
	rd := &blobReader{ctx: ctx, r: rs.r, ids: n.Content, rep: rs.rep, path: src}
	if err := rs.dst.Put(ctx, dst, rs.lim.Reader(ctx, rd), n.Size); err != nil {
		if ctx.Err() == nil {
			rs.fileError(src, "the file could not be restored", err)
		}
		rs.rep.Add(1, 0, src)
		return
	}
	rs.setMode(ctx, dst, n)
	if rs.prec > 0 {
		if err := rs.dst.SetModTime(ctx, dst, n.ModTime); err != nil {
			rs.rep.Warning(src, "the file's time could not be set")
		}
	}
	rs.res.Files++
	rs.res.Bytes += n.Size
	rs.rep.Add(1, 0, src)
}

// freeName finds "stem (YYYY-MM-DD)ext", then "stem (YYYY-MM-DD 2)ext"
// and so on, that is free at the destination.
func (rs *restorer) freeName(ctx context.Context, dst string, t time.Time) (string, error) {
	dir, base := path.Split(dst)
	date := t.UTC().Format("2006-01-02")
	for k := 1; k < 1000; k++ {
		tag := date
		if k > 1 {
			tag = fmt.Sprintf("%s %d", date, k)
		}
		name := dir + names.Tagged(base, " ("+tag+")")
		if _, err := rs.dst.Stat(ctx, name); errors.Is(err, backend.ErrNotExist) {
			return name, nil
		} else if err != nil {
			return "", err
		}
	}
	return "", errors.New("too many copies")
}

// blobReader streams the data blobs of a file.
type blobReader struct {
	ctx  context.Context
	r    *Repository
	ids  []pack.ID
	rep  *runner.Reporter
	path string
	cur  []byte
}

func (b *blobReader) Read(p []byte) (int, error) {
	for len(b.cur) == 0 {
		if len(b.ids) == 0 {
			return 0, io.EOF
		}
		data, err := b.r.readBlob(b.ctx, pack.Data, b.ids[0])
		if err != nil {
			return 0, err
		}
		b.ids = b.ids[1:]
		b.cur = data
		if b.rep != nil {
			b.rep.Add(0, int64(len(data)), b.path)
		}
	}
	n := copy(p, b.cur)
	b.cur = b.cur[n:]
	return n, nil
}
