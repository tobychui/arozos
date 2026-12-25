package manager

import (
	"context"
	"errors"
	"fmt"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo"
)

// TaskRepair reads a backup in full and repairs the damage it finds.
const TaskRepair = "repair"

// maxLost is how many lost files a run record lists.
const maxLost = 100

// RepairSummary is what a repair task found and did, for every kind of
// backup. Files and the counts of damage are packs for a versioned backup,
// which Packs says.
type RepairSummary struct {
	Packs bool `json:"packs,omitempty"`
	// Share is the part of the backup read: 1, or a health check's slice.
	Share float64 `json:"share,omitempty"`
	// RoundDone is set when a health check read the last slice of a round.
	RoundDone bool  `json:"roundDone,omitempty"`
	Files     int64 `json:"files"`
	Bytes     int64 `json:"bytes"` // read
	Damaged   int64 `json:"damaged"`
	Repaired  int64 `json:"repaired"`
	// Restored are the backup's own files that were damaged (its index,
	// keys, recovery records and the like) and have been made again.
	Restored int64 `json:"restored"`
	Changed  int64 `json:"changed"` // files something else changed; left alone
	// Lost files could not be repaired.
	Lost          int64           `json:"lost"`
	LostFiles     []repo.LostFile `json:"lostFiles,omitempty"` // up to maxLost
	LostSnapshots []string        `json:"lostSnapshots,omitempty"`
	Problems      []string        `json:"problems,omitempty"`
	// Protected reports whether the backup has recovery records.
	Protected bool `json:"protected"`
	// Fetched files or packs came from a copy of the backup, From.
	Fetched int64  `json:"fetched,omitempty"`
	From    string `json:"from,omitempty"`
}

// Clean reports whether the backup is in order now.
func (s *RepairSummary) Clean() bool {
	return s.Lost == 0 && len(s.LostSnapshots) == 0 && len(s.Problems) == 0
}

// Found reports whether anything was damaged.
func (s *RepairSummary) Found() bool { return s.Damaged > 0 || s.Restored > 0 || !s.Clean() }

// RepairNow queues a repair of a job's backup.
func (m *Manager) RepairNow(jobID string) error {
	return m.enqueue(jobID, TaskRepair, TriggerManual, false)
}

// heal writes the files without which a backup cannot be opened again from
// their second copies if they are damaged, and returns which it wrote. Only
// backups with recovery records have such copies.
func heal(ctx context.Context, s backend.Store) ([]string, error) {
	var out []string
	fixed, err := recovery.FixManifest(ctx, s)
	if err != nil {
		return nil, fmt.Errorf("a damaged file of the backup could not be written again: %w", err)
	}
	if fixed {
		out = append(out, backup.ManifestName)
	}
	man, err := backup.ReadManifest(ctx, s)
	if err != nil {
		return out, nil // whoever opens the backup says what is wrong
	}
	switch man.Kind {
	case backup.KindMirror:
		tree, ok := s.(backend.Tree)
		if !ok {
			return out, nil
		}
		if fixed, err = mirror.FixSettings(ctx, tree); fixed {
			out = append(out, mirror.SettingsName)
		}
	case backup.KindRepository:
		r, oerr := repo.Open(ctx, s)
		if oerr != nil {
			return out, nil
		}
		var keys []string
		keys, err = r.FixKeys(ctx, nil)
		out = append(out, keys...)
	}
	if err != nil {
		return out, fmt.Errorf("a damaged file of the backup could not be written again: %w", err)
	}
	return out, nil
}

// healFor is heal for a backup run: it goes on either way, with a warning
// in the run record.
func (m *Manager) healFor(ctx context.Context, s backend.Store, rec *RunRecord) {
	fixed, err := heal(ctx, s)
	if err != nil && ctx.Err() == nil {
		rec.Warnings = append(rec.Warnings, err.Error())
	}
	if len(fixed) > 0 {
		rec.Warnings = append(rec.Warnings, fmt.Sprintf("%d damaged files of the backup itself were repaired; check the backup, since the disk may be failing", len(fixed)))
	}
}

// repairBackup runs one repair task.
func (m *Manager) repairBackup(t *task, rec *RunRecord) {
	var sum *RepairSummary
	var err error
	share := 1.0
	if t.kind == TaskScrub {
		share = scrubShare(t.job)
	}
	if t.job.Kind == KindVersioned {
		sum, err = m.repairVersioned(t, rec, share)
	} else {
		sum, err = m.repairMirror(t, rec, share)
	}
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	if sum == nil {
		rec.Warnings = append(rec.Warnings, "No run has finished on this backup yet, so there was nothing to repair")
		sum = &RepairSummary{}
	}
	if len(sum.LostFiles) > maxLost {
		sum.LostFiles = sum.LostFiles[:maxLost]
	}
	rec.Fix = sum
	rec.Status = string(mirror.StatusOK)
	if !sum.Clean() {
		rec.Status = string(mirror.StatusErrors)
	}
}

// repairMirror repairs a mirror or sync backup from its recovery records
// and from the folder it backs up. It returns nil when there is nothing to
// repair yet.
func (m *Manager) repairMirror(t *task, rec *RunRecord, share float64) (*RepairSummary, error) {
	ctx, j := t.ctx, t.job
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, true)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	fixed, err := heal(ctx, tree)
	if err != nil {
		return nil, err
	}
	target, err := mirror.Open(ctx, tree)
	if err != nil {
		return nil, fmt.Errorf("the backup cannot be opened: %w", err)
	}
	ro := mirror.RepairOptions{Share: share}
	// Without the source the recovery records may still do.
	if s, err := m.openSource(j); err == nil {
		defer s.Close()
		ro.Source = s
	}
	// A copy has the files as they were backed up, which the source may
	// no longer have.
	from := ""
	if trees, names := m.copyTrees(ctx, j); len(trees) > 0 {
		for _, t := range trees {
			defer t.Close()
		}
		ro.From, from = trees[0], names[0]
	}
	res, err := target.Repair(ctx, m.engineOptions(t), ro)
	if err != nil {
		return nil, err
	}
	if !res.HashList {
		return nil, nil
	}
	sum := &RepairSummary{
		Share:     share,
		RoundDone: res.RoundDone,
		Files:     res.Files,
		Bytes:     res.BytesRead,
		Damaged:   res.Damaged,
		Repaired:  res.Rebuilt + res.Copied,
		Restored:  int64(len(fixed) + len(res.Objects) + res.RecordsRenewed),
		Changed:   res.ChangedCount,
		Lost:      res.LostCount,
		Problems:  res.Problems,
		Protected: res.Recovery != nil,
		Fetched:   res.Fetched,
	}
	if res.Fetched > 0 {
		sum.From = from
	}
	for _, p := range res.Lost {
		sum.LostFiles = append(sum.LostFiles, repo.LostFile{Path: p})
	}
	if sum.Lost > 0 && ro.Source == nil {
		rec.Warnings = append(rec.Warnings, "The folder that is backed up could not be read, so no file was taken from it")
	}
	return sum, nil
}

// repairVersioned repairs a repository.
func (m *Manager) repairVersioned(t *task, rec *RunRecord, share float64) (*RepairSummary, error) {
	ctx, j := t.ctx, t.job
	tree, err := m.openTarget(ctx, j.Owner, j.Target, true)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	fixed, err := heal(ctx, tree)
	if err != nil {
		return nil, err
	}
	r, err := repo.Open(ctx, tree)
	if err != nil {
		return nil, explainOpen(err)
	}
	if err := m.unlockSaved(ctx, r, j); err != nil {
		return nil, err
	}
	// Whatever the web app keeps open may be about to change.
	defer m.invalidateRepo(j.ID)
	// A scheduled health check holds on to what is past repair, so the
	// owner decides with a repair of their own.
	ro := repo.RepairOptions{Share: share, Hold: share < 1}
	from := ""
	if cr, cs, name := m.copyRepo(ctx, j, r.ID()); cr != nil {
		defer cs.Close()
		ro.From, from = cr, name
	}
	res, err := r.Repair(ctx, m.engineOptions(t), ro)
	if err != nil {
		return nil, err
	}
	if res.Fetched == 0 {
		from = ""
	}
	return &RepairSummary{
		Fetched:       int64(res.Fetched),
		From:          from,
		Packs:         true,
		Share:         share,
		RoundDone:     res.RoundDone,
		Files:         int64(res.Packs),
		Bytes:         res.BytesRead,
		Damaged:       int64(res.Damaged),
		Repaired:      int64(res.Rebuilt),
		Restored:      int64(len(fixed) + len(res.Objects) + res.Indexed + res.RecordsRenewed),
		Lost:          int64(res.LostCount),
		LostFiles:     res.LostFiles,
		LostSnapshots: res.LostSnapshots,
		Problems:      res.Problems,
		Protected:     res.Recovery != nil,
	}, nil
}

// followRecovery removes the recovery records of a repository whose job no
// longer wants any. Runs of a job that does make and keep them themselves.
func (m *Manager) followRecovery(ctx context.Context, r *repo.Repository, j Job, opts *backup.Options) error {
	if j.Versioned.Recovery > 0 {
		return nil
	}
	has, err := r.Protected(ctx)
	if err == nil && has {
		err = r.Unprotect(ctx, opts)
	}
	return err
}

// notifyRepair reports a finished repair to the owner, who started it.
func (m *Manager) notifyRepair(j Job, r RunRecord) {
	n := Notice{JobID: j.ID, Level: "info"}
	switch {
	case r.Status == "canceled":
		return
	case r.Fix == nil:
		n.Level = "error"
		n.Title = "Repair failed"
		n.Message = j.Name + ": " + r.Error
	case !r.Fix.Clean():
		n.Level = "warning"
		n.Title = "Backup repaired in part"
		n.Message = fmt.Sprintf("%s: %d damaged files could not be repaired. See the run for the list.", j.Name, r.Fix.Lost)
		if r.Fix.Lost == 0 {
			n.Message = j.Name + ": not all of the damage could be repaired. See the run for the details."
		}
	case r.Fix.Found():
		n.Title = "Backup repaired"
		n.Message = j.Name + ": the damage that was found has been repaired."
	default:
		n.Title = "Backup checked"
		n.Message = j.Name + ": no damage was found, so nothing had to be repaired."
	}
	m.host.Notify(j.Owner, n)
}

// errRecoveryPercent says what a job's self-repair setting may be.
var errRecoveryPercent = errors.New("self-repair must be off or take 5 to 50 percent")
