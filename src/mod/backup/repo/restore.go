package repo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/repo/pack"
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
	Unchanged int64       `json:"unchanged"` // already there, same size and time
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
// the same size and time are left as they are; other files of the same
// name are handled by ro.Conflict. Errors on single files are collected
// and the restore goes on.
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
		if err != nil {
			return nil, err
		}
		if rel == "" && n.Type != TypeDir {
			rel = baseName(cp)
		}
		items = append(items, item{src: cp, dst: joinPath(to, rel), node: n})
		if n.Type == TypeDir {
			if err := r.walkTree(ctx, cp, *n.Subtree, func(_ string, c *Node) error {
				if c.Type == TypeFile {
					files++
					size += c.Size
				}
				return nil
			}); err != nil {
				return nil, err
			}
		} else if n.Type == TypeFile {
			files++
			size += n.Size
		}
	}
	rs := &restorer{
		r: r, dst: dst, ro: ro,
		rep:  runner.New(opts, backup.NewRunID(opts.Now())),
		lim:  runner.NewLimiter(opts.Limit),
		prec: dst.Capabilities().ModTimePrecision,
	}
	rs.rep.Start(backup.PhaseApply, files, size)
	defer rs.rep.End()
	for _, it := range items {
		if err := rs.node(ctx, it.src, it.dst, it.node); err != nil {
			return &rs.res, err
		}
	}
	return &rs.res, nil
}

// node restores one node; it returns only errors that stop the restore.
func (rs *restorer) node(ctx context.Context, src, dst string, n *Node) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	switch n.Type {
	case TypeSymlink:
		rs.res.Links++
		rs.rep.Warning(src, "symbolic links are not restored; it pointed to "+n.Target)
		return nil
	case TypeFile:
		rs.file(ctx, src, dst, n)
		return ctx.Err()
	}
	if dst != "" {
		target, ok := rs.dirTarget(ctx, src, dst, n)
		if !ok {
			return ctx.Err()
		}
		dst = target
		if err := rs.dst.MkdirAll(ctx, dst); err != nil {
			rs.fileError(src, "the folder cannot be created", err)
			return ctx.Err()
		}
		rs.res.Dirs++
	}
	t, err := rs.r.LoadTree(ctx, *n.Subtree)
	if err != nil {
		rs.fileError(src, "the folder cannot be read from the backup", err)
		return ctx.Err()
	}
	for i := range t.Nodes {
		c := &t.Nodes[i]
		if err := rs.node(ctx, joinPath(src, c.Name), joinPath(dst, c.Name), c); err != nil {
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

// dirTarget decides where a folder goes when a file is in its way.
func (rs *restorer) dirTarget(ctx context.Context, src, dst string, n *Node) (string, bool) {
	info, err := rs.dst.Stat(ctx, dst)
	if err != nil || info.IsDir {
		return dst, true
	}
	switch rs.ro.Conflict {
	case KeepBoth:
		name, err := rs.freeName(ctx, dst, n.ModTime)
		if err != nil {
			rs.fileError(src, "no free name was found next to the file in the way", err)
			return "", false
		}
		rs.res.Renamed++
		return name, true
	case Skip:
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

func (rs *restorer) file(ctx context.Context, src, dst string, n *Node) {
	info, err := rs.dst.Stat(ctx, dst)
	switch {
	case errors.Is(err, backend.ErrNotExist):
	case err != nil:
		rs.fileError(src, "the destination cannot be checked", err)
		rs.rep.Add(1, n.Size, src)
		return
	case !info.IsDir && info.Size == n.Size && rs.sameTime(info.ModTime, n.ModTime):
		rs.res.Unchanged++
		rs.rep.Add(1, n.Size, src)
		return
	case rs.ro.Conflict == Skip:
		rs.res.Skipped++
		rs.rep.Add(1, n.Size, src)
		return
	case rs.ro.Conflict == KeepBoth || info.IsDir:
		if rs.ro.Conflict == Overwrite {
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
	stem, ext := base, ""
	if i := strings.LastIndexByte(base, '.'); i > 0 {
		stem, ext = base[:i], base[i:]
	}
	date := t.UTC().Format("2006-01-02")
	for k := 1; k < 1000; k++ {
		tag := date
		if k > 1 {
			tag = fmt.Sprintf("%s %d", date, k)
		}
		name := dir + stem + " (" + tag + ")" + ext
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
