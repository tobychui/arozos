package manager

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/scan"
	"imuslab.com/arozos/mod/backup/source"
)

// Limits of a restore test.
const (
	drillFiles = 12        // files restored
	drillBytes = 256 << 20 // at most, all together
	drillPool  = 200       // files a mirror's sample is drawn from
)

// Results of one file of a restore test.
const (
	DrillMatch   = "match"   // restored, and equal to the original
	DrillIntact  = "intact"  // restored as it was backed up; the original changed since or is gone
	DrillDiffers = "differs" // restored as backed up, but the original differs though its date and size did not change
	DrillFailed  = "failed"  // could not be restored as it was backed up
)

// DrillSummary is what a restore test found.
type DrillSummary struct {
	Snapshot string      `json:"snapshot,omitempty"` // the snapshot restored from
	Files    int         `json:"files"`              // files tried
	Bytes    int64       `json:"bytes"`              // restored
	Matched  int         `json:"matched"`
	Intact   int         `json:"intact"`
	Differs  int         `json:"differs"`
	Failed   int         `json:"failed"`
	Samples  []DrillFile `json:"samples"`
}

// DrillFile is one file of a restore test.
type DrillFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Result string `json:"result"`
	Error  string `json:"error,omitempty"`
}

func (s *DrillSummary) add(f DrillFile) {
	s.Files++
	s.Samples = append(s.Samples, f)
	switch f.Result {
	case DrillMatch:
		s.Matched++
	case DrillIntact:
		s.Intact++
	case DrillDiffers:
		s.Differs++
	default:
		s.Failed++
	}
	if f.Result != DrillFailed {
		s.Bytes += f.Size
	}
}

// drill runs one restore test.
func (m *Manager) drill(t *task, rec *RunRecord) {
	var sum *DrillSummary
	var err error
	if t.job.Kind == KindVersioned {
		sum, err = m.drillVersioned(t)
	} else {
		sum, err = m.drillMirror(t)
	}
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	rec.Status = string(mirror.StatusOK)
	if sum == nil {
		rec.Warnings = append(rec.Warnings, "No run has finished on this backup yet, so there was nothing to restore")
		return
	}
	rec.Drill = sum
	rec.Snapshot = sum.Snapshot
	if sum.Failed > 0 {
		rec.Status = StatusDamaged
	}
}

// drillProgress reports the files of a restore test as they are compared.
func (m *Manager) drillProgress(t *task, kind backup.EventKind, p backup.Progress, path string) {
	m.onEvent(t, backup.Event{Kind: kind, Phase: backup.PhaseVerify, Progress: p, Path: path})
}

// drillMirror reads a sample of a mirror or sync backup's files and compares
// them with its hash list and with the originals. Reading a copy is all a
// restore of these backups does.
func (m *Manager) drillMirror(t *task) (*DrillSummary, error) {
	ctx, j := t.ctx, t.job
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, false)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	target, err := mirror.Open(ctx, tree)
	if err != nil {
		return nil, fmt.Errorf("the backup cannot be opened: %w", err)
	}
	var pool []mirror.Entry
	seen := 0
	found, err := target.Files(ctx, func(e mirror.Entry) error {
		// Kept versions and files a sync keeps after their deletion have
		// no original to compare with; damage found earlier is known.
		if e.Kept || !e.Gone.IsZero() || e.Damaged || e.Hash == "" || e.Size > drillBytes {
			return nil
		}
		seen++
		if len(pool) < drillPool {
			pool = append(pool, e)
		} else if k := rand.IntN(seen); k < drillPool {
			pool[k] = e
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("the list of backed up files cannot be read: %w", err)
	}
	if !found {
		return nil, nil
	}
	rand.Shuffle(len(pool), func(a, b int) { pool[a], pool[b] = pool[b], pool[a] })
	var picks []mirror.Entry
	var total int64
	for _, e := range pool {
		if len(picks) == drillFiles {
			break
		}
		if total+e.Size <= drillBytes {
			picks = append(picks, e)
			total += e.Size
		}
	}
	src, _ := m.openSource(j) // without it, files are compared with the hash list only
	if src != nil {
		defer src.Close()
	}
	sum := &DrillSummary{Samples: []DrillFile{}}
	p := backup.Progress{FilesTotal: int64(len(picks)), BytesTotal: total}
	m.drillProgress(t, backup.EventPhaseStart, p, "")
	for _, e := range picks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		f := DrillFile{Path: e.Path, Size: e.Size}
		hash, n, err := hashOf(ctx, func() (io.ReadCloser, error) { return tree.Get(ctx, e.Path, 0, -1) })
		switch {
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case err != nil:
			f.Result, f.Error = DrillFailed, "could not be read: "+err.Error()
		case n != e.Size || hash != e.Hash:
			f.Result, f.Error = DrillFailed, "is not the file that was backed up"
		default:
			f.Result = compareOriginal(ctx, src, e.Path, e.Size, e.ModTime, hash)
		}
		sum.add(f)
		p.FilesDone++
		p.BytesDone += e.Size
		m.drillProgress(t, backup.EventProgress, p, e.Path)
	}
	return sum, nil
}

// drillVersioned restores a sample of files of the newest snapshot into a
// temporary folder, the way a restore does, and compares them with the
// originals.
func (m *Manager) drillVersioned(t *task) (*DrillSummary, error) {
	ctx, j := t.ctx, t.job
	r, tree, err := m.openRepo(ctx, j, false)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	if len(snaps) == 0 {
		return nil, nil
	}
	s := snaps[len(snaps)-1]
	for i := len(snaps) - 1; i >= 0; i-- {
		if !snaps[i].Suspect {
			s = snaps[i]
			break
		}
	}
	sum := &DrillSummary{Snapshot: s.ID.String(), Samples: []DrillFile{}}
	picks, broken := sampleSnapshot(ctx, r, s)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, f := range broken {
		sum.add(f)
	}
	if len(picks) == 0 {
		return sum, nil
	}
	dir, err := os.MkdirTemp(m.opts.CacheDir, "drill-")
	if err != nil {
		return nil, fmt.Errorf("no temporary folder for the restore test: %w", err)
	}
	defer os.RemoveAll(dir)
	dst, err := openDrillFolder(dir)
	if err != nil {
		return nil, err
	}
	defer dst.Close()
	paths := make([]string, len(picks))
	for i, p := range picks {
		paths[i] = p.path
	}
	res, err := r.Restore(ctx, s, dst, m.engineOptions(t), repo.RestoreOptions{Paths: paths})
	if err != nil {
		return nil, err
	}
	failed := map[string]string{}
	for _, e := range res.Errors {
		failed[e.Path] = e.Message
	}
	src, _ := m.openSource(j)
	if src != nil {
		defer src.Close()
	}
	p := backup.Progress{FilesTotal: int64(len(picks))}
	for _, pk := range picks {
		p.BytesTotal += pk.node.Size
	}
	m.drillProgress(t, backup.EventPhaseStart, p, "")
	for _, pk := range picks {
		f := DrillFile{Path: pk.path, Size: pk.node.Size}
		msg, bad := failed[pk.path]
		hash, n, err := "", int64(0), error(nil)
		if !bad {
			hash, n, err = hashOf(ctx, func() (io.ReadCloser, error) { return dst.Get(ctx, pk.path, 0, -1) })
			if err != nil {
				msg, bad = "was not restored: "+err.Error(), true
			}
		}
		if bad && ctx.Err() == nil {
			// The temporary folder may refuse a name that is fine where the
			// file came from. That says nothing about the backup, so look at
			// what is in it.
			h := sha256.New()
			if n, err = r.WriteFile(ctx, &pk.node, h); err == nil {
				hash, bad = hex.EncodeToString(h.Sum(nil)), false
			}
		}
		switch {
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case bad:
			f.Result, f.Error = DrillFailed, msg
		case n != pk.node.Size:
			f.Result, f.Error = DrillFailed, fmt.Sprintf("was restored with %d bytes instead of %d", n, pk.node.Size)
		default:
			f.Result = compareOriginal(ctx, src, pk.path, pk.node.Size, pk.node.ModTime, hash)
		}
		sum.add(f)
		p.FilesDone++
		p.BytesDone += pk.node.Size
		m.drillProgress(t, backup.EventProgress, p, pk.path)
	}
	return sum, nil
}

// openDrillFolder opens the temporary folder of a restore test. Tests
// replace it.
var openDrillFolder = func(dir string) (backend.Tree, error) { return local.Open(dir) }

type drillPick struct {
	path string
	node repo.Node
}

// sampleSnapshot picks files of a snapshot by walking down from the top
// folder at random, which reads a few folders instead of all of them.
// Folders that cannot be read are returned as failed files.
func sampleSnapshot(ctx context.Context, r *repo.Repository, s *repo.Snapshot) ([]drillPick, []DrillFile) {
	var picks []drillPick
	var broken []DrillFile
	used := map[string]bool{}
	var total int64
	for try := 0; try < drillFiles*6 && len(picks) < drillFiles && ctx.Err() == nil; try++ {
		dir := ""
		for depth := 0; depth < 64; depth++ {
			nodes, err := r.ReadDir(ctx, s, dir)
			if err != nil {
				if ctx.Err() == nil && !used[dir+"/"] {
					used[dir+"/"] = true
					broken = append(broken, DrillFile{Path: dir + "/", Result: DrillFailed, Error: "the folder cannot be read: " + err.Error()})
				}
				break
			}
			var choice []repo.Node
			for _, n := range nodes {
				if n.Type == repo.TypeDir || (n.Type == repo.TypeFile && total+n.Size <= drillBytes) {
					choice = append(choice, n)
				}
			}
			if len(choice) == 0 {
				break
			}
			n := choice[rand.IntN(len(choice))]
			p := n.Name
			if dir != "" {
				p = dir + "/" + n.Name
			}
			if n.Type == repo.TypeDir {
				dir = p
				continue
			}
			// One of two names that differ only in letter case is enough: the
			// temporary folder may hold only one of them.
			if k := scan.Fold(p); !used[k] {
				used[k] = true
				picks = append(picks, drillPick{path: p, node: n})
				total += n.Size
			}
			break
		}
	}
	return picks, broken
}

// hashOf reads what open opens to its end and returns its SHA-256.
func hashOf(ctx context.Context, open func() (io.ReadCloser, error)) (string, int64, error) {
	rc, err := open()
	if err != nil {
		return "", 0, err
	}
	defer rc.Close()
	h := sha256.New()
	n, err := io.Copy(h, ctxReader{ctx, rc})
	if err != nil {
		return "", n, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(b)
}

// compareOriginal compares a restored file with the one that was backed up,
// when that is still there with the same size and date.
func compareOriginal(ctx context.Context, src source.Source, p string, size int64, mtime time.Time, hash string) string {
	if src == nil {
		return DrillIntact
	}
	e, err := src.Stat(ctx, p)
	if err != nil || e.Kind != source.KindFile || e.Size != size || !closeTimes(e.ModTime, mtime) {
		return DrillIntact
	}
	h, n, err := hashOf(ctx, func() (io.ReadCloser, error) { return src.Open(ctx, p) })
	switch {
	case err != nil || n != size:
		return DrillIntact // it changed while it was read
	case h == hash:
		return DrillMatch
	}
	return DrillDiffers
}

// closeTimes compares modification times as precisely as FAT disks keep
// them.
func closeTimes(a, b time.Time) bool {
	d := a.Sub(b)
	return d > -2*time.Second && d < 2*time.Second
}
