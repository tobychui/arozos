package repo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"strings"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/internal/times"
	"imuslab.com/arozos/mod/backup/repo/chunker"
	"imuslab.com/arozos/mod/backup/repo/pack"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/backup/source"
)

// ErrSourceUnavailable: the top folder of the source could not be read, so
// no snapshot was taken.
var ErrSourceUnavailable = errors.New("the source cannot be read")

// BackupOptions describe one backup run.
type BackupOptions struct {
	// Job groups the snapshots of one backup for retention and for finding
	// the parent. Label, Source and Program are stored for people.
	Job     string
	Label   string
	Source  string
	Program string
	// Exclude lists patterns of paths to leave out (scan.NewFilter).
	Exclude []string
	// Parent names the snapshot to compare with ("latest", an id or a
	// prefix). "" takes the newest snapshot of Job; NoParent reads every
	// file again.
	Parent   string
	NoParent bool
	// Limits of the safety checks. A run that trips one still takes its
	// snapshot, marks it suspect and pins the last good snapshot.
	Limits guard.Limits
	// RehashDays: when above 0, files that look unchanged are read again
	// once they were last read this many days ago, to catch silent
	// corruption (guard.RuleBitRot).
	RehashDays int
	// Recovery keeps recovery records worth about this percentage of the
	// data, so damage to the repository can be repaired (package recovery).
	// 0 makes none, and leaves records that are there as they are.
	Recovery int
	// Workers compress and seal in parallel; 0 picks up to 4.
	Workers int
}

// FileError is one file a run or a restore could not handle.
type FileError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
	Err     string `json:"err,omitempty"`
}

// MaxErrors is how many file errors a result lists; Stats.Errors counts
// them all.
const MaxErrors = 1000

// BackupResult describes a backup run.
type BackupResult struct {
	Run      string       `json:"run"`
	Snapshot *Snapshot    `json:"-"`
	Guard    guard.Report `json:"guard"`
	// Pinned is the snapshot pinned because a safety check tripped.
	Pinned string      `json:"pinned,omitempty"`
	Errors []FileError `json:"errors,omitempty"`
	// Protect is what bringing the recovery records up to date did.
	Protect *ProtectResult `json:"protect,omitempty"`
}

type backupRun struct {
	r       *Repository
	src     source.Source
	opts    *backup.Options
	bo      BackupOptions
	rep     *runner.Reporter
	filter  *scan.Filter
	p       *packer
	chunks  *chunker.Chunker
	now     time.Time
	stats   Stats
	matched int64
	gs      guard.Stats
	samples map[guard.Rule][]string
	errors  []FileError
}

func (b *backupRun) fileError(p, message string, err error) {
	b.stats.Errors++
	if len(b.errors) < MaxErrors {
		fe := FileError{Path: p, Message: message}
		if err != nil {
			fe.Err = err.Error()
		}
		b.errors = append(b.errors, fe)
	}
	b.rep.FileError(p, message, err)
}

func (b *backupRun) sample(rule guard.Rule, p string) {
	if len(b.samples[rule]) < guard.MaxSamples*4 {
		b.samples[rule] = append(b.samples[rule], p)
	}
}

// Backup takes a snapshot of src. The repository must be unlocked.
func (r *Repository) Backup(ctx context.Context, src source.Source, opts *backup.Options, bo BackupOptions) (*BackupResult, error) {
	codec, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	filter, err := scan.NewFilter(bo.Exclude)
	if err != nil {
		return nil, err
	}
	if err := checkPercent(bo.Recovery); err != nil {
		return nil, err
	}
	now := opts.Now()
	run := backup.NewRunID(now)
	rep := runner.New(opts, run)
	l, err := r.lock(ctx, opts, "backup")
	if err != nil {
		return nil, err
	}
	defer l.Release(context.WithoutCancel(ctx))

	if _, err := src.ReadDir(ctx, ""); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrSourceUnavailable, err)
	}
	if err := r.LoadIndex(ctx); err != nil {
		return nil, fmt.Errorf("the backup's index cannot be read: %w", err)
	}
	if n := len(r.IndexProblems()); n > 0 {
		rep.Warning("", fmt.Sprintf("%d index files of the backup are damaged, so some data is stored again; repair the backup", n))
	}
	r.mu.Lock()
	idx, cutter := r.idx, r.cutter
	r.mu.Unlock()

	parent, parentTree := r.findParent(ctx, rep, bo)

	rep.Start(backup.PhaseScan, -1, -1)
	files, size := countSource(ctx, src, filter)
	rep.End()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	b := &backupRun{
		r: r, src: src, opts: opts, bo: bo, rep: rep, filter: filter, now: now,
		chunks:  chunker.New(cutter, nil),
		samples: map[guard.Rule][]string{},
	}
	// Nothing that goes wrong with the recovery records fails the run.
	lim := runner.NewLimiter(opts.Limit)
	var protect *protector
	var protectErr error
	if bo.Recovery > 0 {
		protect, protectErr = r.newProtector(ctx, bo.Recovery, lim)
	}
	b.p = newPacker(ctx, r, codec, idx, lim, bo.Workers)
	b.p.protect = protect
	rep.Start(backup.PhaseApply, files, size)
	root, err := b.dir(ctx, "", parentTree)
	if err == nil {
		err = l.Check()
	}
	if ferr := b.p.finish(err == nil); err == nil {
		err = ferr
	}
	rep.End()
	b.stats.AddedBlobs, b.stats.AddedBytes, b.stats.StoredBytes = b.p.added.blobs, b.p.added.bytes, b.p.added.stored
	if err != nil {
		return nil, err
	}

	rep.Start(backup.PhaseGuard, -1, -1)
	if parent != nil {
		b.gs.Files = parent.Stats.Files
		b.stats.Removed = parent.Stats.Files - b.matched
		if b.stats.Removed < 0 {
			b.stats.Removed = 0
		}
	}
	b.gs.Added, b.gs.Modified, b.gs.Deleted = b.stats.New, b.stats.Changed, b.stats.Removed
	report := guard.Check(b.gs, b.samples, bo.Limits)
	rep.End()

	rep.Start(backup.PhaseCommit, -1, -1)
	snap := &Snapshot{
		Time: now, Tree: root, Host: opts.HostName(), Job: bo.Job, Label: bo.Label,
		Source: bo.Source, Program: bo.Program, Stats: b.stats,
	}
	if parent != nil {
		pid := parent.ID
		snap.Parent = &pid
	}
	res := &BackupResult{Run: run, Guard: report, Errors: b.errors}
	if report.Tripped() {
		snap.Suspect = true
		for _, f := range report.Findings {
			snap.Findings = append(snap.Findings, f.Message)
		}
	}
	if err := l.Check(); err != nil {
		return nil, err
	}
	if err := r.saveSnapshot(ctx, snap); err != nil {
		return nil, err
	}
	res.Snapshot = snap
	if report.Tripped() {
		if good := r.lastGood(ctx, bo, snap); good != nil {
			reason := "kept because the next run found: " + snap.Findings[0]
			if err := r.Pin(ctx, good.ID, reason, now); err != nil {
				rep.Warning("", "the last good snapshot could not be pinned: "+err.Error())
			} else {
				res.Pinned = good.ID.String()
			}
		}
	}
	rep.End()
	if bo.Recovery > 0 {
		if protectErr == nil {
			protectErr = b.p.protectErr
		}
		if protectErr == nil {
			res.Protect, protectErr = r.protectRest(ctx, protect, l, rep)
		}
		if protectErr != nil {
			rep.Warning("", "the recovery records could not be brought up to date: "+protectErr.Error())
		} else if n := len(res.Protect.Damaged); n > 0 {
			rep.Warning("", fmt.Sprintf("%d damaged packs were found while recovery records were made; repair the backup", n))
		}
	}
	return res, nil
}

// findParent picks the snapshot to compare with and loads its tree. A
// parent that cannot be read only makes the run read every file.
func (r *Repository) findParent(ctx context.Context, rep *runner.Reporter, bo BackupOptions) (*Snapshot, *Tree) {
	if bo.NoParent {
		return nil, nil
	}
	var parent *Snapshot
	if bo.Parent != "" {
		s, err := r.FindSnapshot(ctx, bo.Parent)
		if err != nil {
			rep.Warning("", "the snapshot to compare with cannot be used, so every file is read: "+err.Error())
			return nil, nil
		}
		parent = s
	} else {
		snaps, err := r.Snapshots(ctx)
		if err != nil {
			rep.Warning("", "the earlier snapshots cannot be listed, so every file is read: "+err.Error())
			return nil, nil
		}
		for i := len(snaps) - 1; i >= 0; i-- {
			if sameJob(snaps[i], bo) {
				parent = snaps[i]
				break
			}
		}
	}
	if parent == nil {
		return nil, nil
	}
	t, err := r.LoadTree(ctx, parent.Tree)
	if err != nil {
		rep.Warning("", "the last snapshot cannot be read, so every file is read: "+err.Error())
		return nil, nil
	}
	return parent, t
}

func sameJob(s *Snapshot, bo BackupOptions) bool {
	if bo.Job != "" {
		return s.Job == bo.Job
	}
	return s.Job == "" && s.Source == bo.Source
}

// lastGood returns the newest snapshot of the job before cur that is not
// suspect.
func (r *Repository) lastGood(ctx context.Context, bo BackupOptions, cur *Snapshot) *Snapshot {
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		return nil
	}
	for i := len(snaps) - 1; i >= 0; i-- {
		s := snaps[i]
		if s.ID != cur.ID && !s.Suspect && sameJob(s, bo) && !s.Time.After(cur.Time) {
			return s
		}
	}
	return nil
}

// countSource counts the files and bytes a run will read, for progress.
func countSource(ctx context.Context, src source.Source, f *scan.Filter) (files, size int64) {
	source.Walk(ctx, src, "", func(e source.Entry, err error) error {
		if err != nil {
			return nil
		}
		if f.Excluded(e.Path, e.Kind == source.KindDir) {
			if e.Kind == source.KindDir {
				return source.SkipDir
			}
			return nil
		}
		if e.Kind == source.KindFile {
			files++
			size += e.Size
		}
		return nil
	})
	return files, size
}

// dir stores one folder and returns its tree id. ptree is the folder in the
// parent snapshot, if any.
func (b *backupRun) dir(ctx context.Context, dir string, ptree *Tree) (pack.ID, error) {
	entries, err := b.src.ReadDir(ctx, dir)
	if err != nil {
		return pack.ID{}, err
	}
	source.SortEntries(entries)
	var t Tree
	for _, e := range entries {
		e.ModTime = times.Clamp(e.ModTime)
		if err := ctx.Err(); err != nil {
			return pack.ID{}, err
		}
		if err := b.p.failed(); err != nil {
			return pack.ID{}, err
		}
		name := path.Base(e.Path)
		isDir := e.Kind == source.KindDir
		if b.filter.Excluded(e.Path, isDir) {
			continue
		}
		if !validName(name) {
			b.fileError(e.Path, "this name cannot be stored in a backup", nil)
			continue
		}
		var pn *Node
		if ptree != nil {
			pn = ptree.Find(name)
		}
		switch e.Kind {
		case source.KindDir:
			var psub *Tree
			if pn != nil && pn.Type == TypeDir {
				if psub, err = b.r.LoadTree(ctx, *pn.Subtree); err != nil {
					b.rep.Warning(e.Path, "the folder's last snapshot cannot be read, so its files are read again")
					psub = nil
				}
			}
			id, err := b.dir(ctx, e.Path, psub)
			if err != nil {
				if ctx.Err() != nil || b.p.failed() != nil {
					return pack.ID{}, err
				}
				if pn != nil && pn.Type == TypeDir {
					b.fileError(e.Path, "the folder cannot be read; the previous version is kept", err)
					if err := b.keep(ctx, *pn); err != nil {
						return pack.ID{}, err
					}
					t.Nodes = append(t.Nodes, *pn)
				} else {
					b.fileError(e.Path, "the folder cannot be read", err)
				}
				continue
			}
			b.stats.Dirs++
			t.Nodes = append(t.Nodes, Node{Name: name, Type: TypeDir, ModTime: e.ModTime, Mode: uint32(e.Mode.Perm()), Subtree: &id})
		case source.KindFile:
			n, err := b.file(ctx, e, name, pn)
			if err != nil {
				if ctx.Err() != nil || b.p.failed() != nil {
					return pack.ID{}, err
				}
				if pn != nil && pn.Type == TypeFile {
					b.fileError(e.Path, "the file cannot be read; the previous version is kept", err)
					b.matched++
					b.count(*pn)
					t.Nodes = append(t.Nodes, *pn)
				} else {
					b.fileError(e.Path, "the file cannot be read", err)
				}
				b.rep.Add(1, e.Size, e.Path)
				continue
			}
			t.Nodes = append(t.Nodes, n)
		case source.KindSymlink:
			t.Nodes = append(t.Nodes, Node{Name: name, Type: TypeSymlink, ModTime: e.ModTime, Target: e.LinkTarget})
		default:
			b.stats.Skipped++
		}
	}
	data, err := encodeTree(&t)
	if err != nil {
		return pack.ID{}, err
	}
	if len(data) > maxTree {
		return pack.ID{}, fmt.Errorf("the folder %q has too many entries to store", dir)
	}
	id := pack.ID(b.p.codec.ID(data))
	if b.p.reserve(id) {
		if err := b.p.add(pack.Tree, id, data, true); err != nil {
			return pack.ID{}, err
		}
	}
	return id, nil
}

func (b *backupRun) count(n Node) {
	b.stats.Files++
	b.stats.Bytes += n.Size
}

// keep counts a folder taken over from the parent snapshot as it was, so
// its files are not reported as removed.
func (b *backupRun) keep(ctx context.Context, n Node) error {
	b.stats.Dirs++
	t, err := b.r.LoadTree(ctx, *n.Subtree)
	if err != nil {
		return err
	}
	for _, c := range t.Nodes {
		switch c.Type {
		case TypeDir:
			if err := b.keep(ctx, c); err != nil {
				return err
			}
		case TypeFile:
			b.matched++
			b.count(c)
		}
	}
	return nil
}

// file stores one file, or reuses its node from the parent snapshot when
// size and time say it did not change.
func (b *backupRun) file(ctx context.Context, e source.Entry, name string, pn *Node) (Node, error) {
	if pn != nil && pn.Type != TypeFile {
		pn = nil
	}
	same := pn != nil && pn.Size == e.Size && pn.ModTime.Equal(e.ModTime) && b.allKnown(pn.Content)
	rehash := same && b.bo.RehashDays > 0 &&
		(pn.Checked.IsZero() || b.now.Sub(pn.Checked) >= time.Duration(b.bo.RehashDays)*24*time.Hour)
	if pn != nil {
		b.matched++
	}
	if same && !rehash {
		n := *pn
		n.Name, n.Mode = name, uint32(e.Mode.Perm())
		b.stats.Unchanged++
		b.count(n)
		b.rep.Add(1, e.Size, e.Path)
		return n, nil
	}
	content, size, sample, err := b.read(ctx, e)
	if err != nil {
		return Node{}, err
	}
	if size != e.Size {
		b.rep.Warning(e.Path, "the file changed while it was read; the version read is kept")
	}
	ent := math.Round(guard.Entropy(sample)*100) / 100
	n := Node{
		Name: name, Type: TypeFile, Size: size, ModTime: e.ModTime, Mode: uint32(e.Mode.Perm()),
		Content: content, Entropy: &ent, Checked: b.now,
	}
	b.rep.Add(1, 0, e.Path)
	switch {
	case rehash && !sameContent(content, pn.Content):
		// Same size and time, other content: disk damage, or a program that
		// edits in place and puts the time back, such as an encrypted
		// container. The new content goes into this snapshot, which the
		// safety check marks, and the last good snapshot is pinned: neither
		// version can be lost, and the next run compares with the new one.
		b.gs.BitRot++
		b.sample(guard.RuleBitRot, e.Path)
		b.rep.Warning(e.Path, "the content changed although size and date did not, which may be disk damage; this snapshot has the new content, the pinned one before it the old")
		b.stats.Changed++
	case rehash:
		b.stats.Unchanged++
	case pn != nil:
		b.stats.Changed++
		if pn.Entropy != nil && guard.Scrambled(*pn.Entropy, ent, len(sample)) {
			b.gs.Scrambled++
			b.sample(guard.RuleScrambled, e.Path)
		}
		b.sample(guard.RuleMassModify, e.Path)
	default:
		b.stats.New++
	}
	b.count(n)
	return n, nil
}

func sameContent(a, b []pack.ID) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (b *backupRun) allKnown(ids []pack.ID) bool {
	for _, id := range ids {
		if !b.p.idx.Has(id) {
			return false
		}
	}
	return true
}

// read chunks a file and queues its new chunks.
func (b *backupRun) read(ctx context.Context, e source.Entry) (content []pack.ID, size int64, sample []byte, err error) {
	rc, err := b.src.Open(ctx, e.Path)
	if err != nil {
		return nil, 0, nil, err
	}
	defer rc.Close()
	b.chunks.Reset(rc)
	for {
		if err := ctx.Err(); err != nil {
			return nil, 0, nil, err
		}
		chunk, err := b.chunks.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, 0, nil, err
		}
		if sample == nil {
			n := len(chunk)
			if n > guard.SampleSize {
				n = guard.SampleSize
			}
			sample = append([]byte{}, chunk[:n]...)
		}
		id := pack.ID(b.p.codec.ID(chunk))
		content = append(content, id)
		size += int64(len(chunk))
		if b.p.reserve(id) {
			if err := b.p.add(pack.Data, id, append([]byte(nil), chunk...), true); err != nil {
				return nil, 0, nil, err
			}
		}
		b.rep.Add(0, int64(len(chunk)), e.Path)
	}
	return content, size, sample, nil
}

// String summarises a result for logs.
func (r *BackupResult) String() string {
	if r.Snapshot == nil {
		return "no snapshot"
	}
	s := r.Snapshot.Stats
	return strings.TrimSpace(fmt.Sprintf("snapshot %s: %d files, %d new, %d changed, %d removed, %d bytes added",
		r.Snapshot.ID.Short(), s.Files, s.New, s.Changed, s.Removed, s.AddedBytes))
}
