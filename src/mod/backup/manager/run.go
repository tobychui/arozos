package manager

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/connect"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/mirror"
)

// maxWarnings is how many engine warnings a run record keeps.
const maxWarnings = 20

// resolveSource finds the folder a job backs up as its owner, and checks
// that a backup folder on a drive is not inside it on disk.
func (m *Manager) resolveSource(j Job) (Location, error) {
	src, err := m.host.Resolve(j.Owner, j.Source)
	if err != nil {
		return src, fmt.Errorf("the folder to back up cannot be used: %w", err)
	}
	if IsRemoteTarget(j.Target) {
		return src, nil
	}
	dst, err := m.host.Resolve(j.Owner, j.Target)
	if err != nil {
		return src, fmt.Errorf("the backup folder cannot be used: %w", err)
	}
	if realOverlap(src.Folder.Local, dst.Folder.Local) {
		return src, errors.New("the backup folder must not be inside the folder it backs up, nor the other way round")
	}
	return src, nil
}

// openTarget opens a backup folder, on a drive or a remote, as owner:
// read-only unless write is set.
func (m *Manager) openTarget(ctx context.Context, owner, target string, write bool) (backend.Store, error) {
	if IsRemoteTarget(target) {
		return m.openRemote(ctx, owner, target, write)
	}
	dst, err := m.host.Resolve(owner, target)
	if err != nil {
		return nil, fmt.Errorf("the backup folder cannot be used: %w", err)
	}
	if write && m.inVault(dst.Folder.Local) {
		return nil, errors.New("the backup folder is inside the folder that keeps other servers' backups (the vault); pick another folder")
	}
	if write {
		tree, err := adapter.OpenTarget(dst.Folder, dst.Access, dst.Quota)
		if err != nil {
			return nil, fmt.Errorf("the backup folder cannot be written: %w", err)
		}
		return tree, nil
	}
	tree, err := adapter.OpenTargetReadOnly(dst.Folder, dst.Access)
	if err != nil {
		return nil, fmt.Errorf("the backup folder cannot be opened: %w", err)
	}
	return tree, nil
}

// openTargetTree is openTarget for mirror and sync backups, which need
// folders and modification times.
func (m *Manager) openTargetTree(ctx context.Context, owner, target string, write bool) (backend.Tree, error) {
	s, err := m.openTarget(ctx, owner, target, write)
	if err != nil {
		return nil, err
	}
	t, err := connect.Tree(s)
	if err == nil && !connect.KeepsTimes(s) {
		err = errors.New("this server cannot keep modification times: it can hold versioned backups, but not mirror or sync backups")
	}
	if err != nil {
		s.Close()
		return nil, err
	}
	return t, nil
}

// prepare checks a job's folders as its owner and makes the backup folder a
// backup of the job's kind, or adopts the backup already there.
func (m *Manager) prepare(ctx context.Context, j Job) (prepared, error) {
	m.mu.Lock()
	place := m.placeOfLocked(j.Owner, j.Target)
	for _, p := range m.placesLocked(j.ID, "") {
		if overlaps(p.place, place) {
			m.mu.Unlock()
			return prepared{}, fmt.Errorf("the backup folder is already used by the backup %q", p.name)
		}
	}
	m.mu.Unlock()

	s, err := m.openSource(j)
	if err != nil {
		return prepared{}, err
	}
	s.Close()

	if IsRemoteTarget(j.Target) {
		if err := m.checkVaultTarget(j.Owner, j.Target, j.Kind == KindVersioned && j.Versioned.Encrypted); err != nil {
			return prepared{}, err
		}
		if err := m.recountUsage(ctx, j.Owner, j.Target); err != nil {
			return prepared{}, err
		}
	}
	if j.Kind == KindVersioned {
		store, err := m.openTarget(ctx, j.Owner, j.Target, true)
		if err != nil {
			return prepared{}, err
		}
		defer store.Close()
		return m.prepareVersioned(ctx, store, j)
	}
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, true)
	if err != nil {
		return prepared{}, err
	}
	defer tree.Close()
	_, err = m.openOrCreate(ctx, tree, j, false)
	return prepared{}, err
}

// openOrCreate opens the mirror target in tree, creating it when the folder
// holds no backup. A run (again) passes adopt: a folder that lost its
// backup, such as a reformatted disk, starts over.
func (m *Manager) openOrCreate(ctx context.Context, tree backend.Tree, j Job, again bool) (*mirror.Target, error) {
	t, err := mirror.Open(ctx, tree)
	if err == nil {
		if t.Settings().Mode != j.Settings.Mode {
			return nil, fmt.Errorf("the backup folder holds a %s backup, and this is a %s backup; pick another folder", t.Settings().Mode, j.Settings.Mode)
		}
		return t, nil
	}
	switch {
	case errors.Is(err, backup.ErrNotABackup):
	case errors.Is(err, mirror.ErrNotMirror):
		return nil, errors.New("the backup folder holds versioned backups or another kind of backup; pick another folder")
	case errors.Is(err, backup.ErrFormatTooNew):
		return nil, errors.New("the backup folder holds a backup made by a newer version of ArozOS")
	default:
		return nil, fmt.Errorf("the backup in the backup folder cannot be read: %w", err)
	}
	t, err = mirror.Create(ctx, tree, j.Settings, mirror.CreateOptions{
		Label:         j.Name,
		CreatedBy:     "ArozOS Backup Center " + m.opts.Version,
		AllowNonEmpty: j.UseNonEmpty,
	})
	if errors.Is(err, mirror.ErrNotEmpty) {
		if again {
			return nil, errors.New("the backup folder no longer holds this backup, and it is not empty, so the backup does not start over there")
		}
		return nil, errors.New("the backup folder already has files in it; pick an empty folder, or allow using a folder that has files")
	}
	return t, err
}

// engineOptions are the options of one run of t.
func (m *Manager) engineOptions(t *task) *backup.Options {
	limit := t.job.Limit
	if s := m.Settings(); s.Limit > 0 && (limit == 0 || s.Limit < limit) {
		limit = s.Limit
	}
	if t.kind != TaskRestore {
		if rl := m.remoteLimit(t.job); rl > 0 && (limit == 0 || rl < limit) {
			limit = rl
		}
	}
	return &backup.Options{
		Logger:   m.log.With("job", t.job.ID),
		Events:   func(e backup.Event) { m.onEvent(t, e) },
		Decide:   func(ctx context.Context, r guard.Report) guard.Decision { return m.park(ctx, t, r) },
		Limit:    limit,
		CacheDir: m.opts.CacheDir,
		Host:     m.opts.HostName,
		Clock:    m.opts.Clock,
		LockWait: m.opts.LockWait,
	}
}

func (m *Manager) onEvent(t *task, e backup.Event) {
	m.mu.Lock()
	defer m.mu.Unlock()
	switch e.Kind {
	case backup.EventPhaseStart:
		t.phase = e.Phase
		t.progress = e.Progress
		t.path = ""
	case backup.EventProgress:
		t.progress = e.Progress
		if e.Path != "" {
			t.path = e.Path
		}
	case backup.EventWarning:
		if len(t.warnings) < maxWarnings {
			msg := e.Message
			if e.Path != "" {
				msg = e.Path + ": " + msg
			}
			t.warnings = append(t.warnings, msg)
		}
	}
}

// failure fills a record for a run that could not start or finish.
func (m *Manager) failure(t *task, rec *RunRecord, err error) {
	rec.Status = string(mirror.StatusFailed)
	rec.Error = m.explain(t, err)
	if t.ctx.Err() != nil {
		rec.Status = string(mirror.StatusCanceled)
	}
}

// explain turns an error into the sentence a run record shows.
func (m *Manager) explain(t *task, err error) string {
	switch {
	case err == nil:
		return ""
	case t.ctx.Err() != nil:
		m.mu.Lock()
		closed := m.closed
		m.mu.Unlock()
		if closed {
			return "ArozOS stopped during the run; the next run continues where this one stopped"
		}
		return "Canceled"
	case errors.Is(err, adapter.ErrAccess):
		return "The owner of this backup can no longer use one of its folders (" + err.Error() + ")"
	case errors.Is(err, adapter.ErrQuota):
		return "The owner of this backup has run out of storage space"
	case errors.Is(err, lock.ErrLocked):
		return "Another backup is using the backup folder; this run will be tried again"
	case errors.Is(err, backup.ErrStoppedByGuard):
		return "A safety check found something alarming and the run was canceled; nothing was changed"
	}
	return err.Error()
}

// backup runs one mirror or sync run.
func (m *Manager) backup(t *task, rec *RunRecord) {
	ctx := t.ctx
	j := t.job
	s, err := m.openSource(j)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer s.Close()
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, true)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer tree.Close()
	m.healFor(ctx, tree, rec)
	target, err := m.openOrCreate(ctx, tree, j, true)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	opts := m.engineOptions(t)
	only := t.only
	if !sameSettings(target.Settings(), j.Settings) {
		if err := target.UpdateSettings(ctx, j.Settings, opts); err != nil {
			m.failure(t, rec, fmt.Errorf("the job's settings could not be saved on the backup folder: %w", err))
			return
		}
		only = nil // new settings apply to every file
	}
	res, err := target.Run(ctx, s, opts, mirror.RunOptions{Source: j.Source, Limits: j.Limits, Only: only})
	if res == nil {
		m.failure(t, rec, err)
		return
	}
	rec.Run = res.Run
	rec.Status = string(res.Status)
	rec.Counts = res.Counts
	rec.Guard = res.Guard
	rec.Decision = res.Decision
	rec.Partial = res.Partial
	rec.Errors = res.Errors
	if len(rec.Errors) > maxRecordedErrors {
		rec.Errors = rec.Errors[:maxRecordedErrors]
	}
	if err != nil {
		rec.Error = m.explain(t, err)
	}
}

// sameSettings compares settings, treating an empty list like a nil one.
func sameSettings(a, b mirror.Settings) bool {
	if len(a.Exclude) == 0 && len(b.Exclude) == 0 {
		a.Exclude, b.Exclude = nil, nil
	}
	return reflect.DeepEqual(a, b)
}

// verify checks a job's backup against its hash list.
func (m *Manager) verify(t *task, rec *RunRecord) {
	ctx := t.ctx
	j := t.job
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, t.mark)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer tree.Close()
	target, err := mirror.Open(ctx, tree)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the backup cannot be opened: %w", err))
		return
	}
	res, err := target.Verify(ctx, m.engineOptions(t), mirror.VerifyOptions{Mark: t.mark})
	if res == nil {
		m.failure(t, rec, err)
		return
	}
	sum := &VerifySummary{
		Files:   res.Files,
		Bytes:   res.Bytes,
		OK:      res.OK,
		Damaged: res.DamagedCount,
		Changed: res.ChangedCount,
		Missing: res.MissingCount,
		Marked:  res.Marked,
		Errors:  len(res.Errors),
	}
	for _, list := range [][]string{res.Damaged, res.Changed, res.Missing} {
		for _, p := range list {
			if len(sum.Examples) < 20 {
				sum.Examples = append(sum.Examples, p)
			}
		}
	}
	rec.Verify = sum
	rec.Errors = res.Errors
	if len(rec.Errors) > maxRecordedErrors {
		rec.Errors = rec.Errors[:maxRecordedErrors]
	}
	switch {
	case err != nil:
		m.failure(t, rec, err)
	case !res.HashList:
		rec.Status = StatusVerified
		rec.Warnings = append(rec.Warnings, "No run has finished on this backup yet, so there was nothing to check")
	case res.Clean():
		rec.Status = StatusVerified
	default:
		rec.Status = StatusDamaged
	}
}

// --- guard decisions -----------------------------------------------------------

// Pending is a run that waits for its owner to decide on a guard finding.
type Pending struct {
	JobID      string       `json:"jobId"`
	JobName    string       `json:"jobName"`
	Owner      string       `json:"owner"`
	Since      time.Time    `json:"since"`
	Deadline   time.Time    `json:"deadline"`
	Unattended string       `json:"unattended"` // what happens at the deadline
	Report     guard.Report `json:"report"`
	// Source and Target of the job; the paths of the report are relative
	// to them.
	Source string `json:"source"`
	Target string `json:"target"`
	// Copy names the copy a copy run would change; Source is then the
	// backup and Target the copy's folder.
	Copy string `json:"copy,omitempty"`

	answer chan guard.Decision
}

// park makes a run wait for its owner's decision.
func (m *Manager) park(ctx context.Context, t *task, r guard.Report) guard.Decision {
	now := m.now()
	p := &Pending{
		JobID:      t.job.ID,
		JobName:    t.job.Name,
		Owner:      t.job.Owner,
		Since:      now,
		Deadline:   now.Add(m.opts.DecisionTimeout),
		Unattended: t.job.Unattended,
		Report:     r,
		Source:     t.job.Source,
		Target:     t.job.Target,
		answer:     make(chan guard.Decision, 1),
	}
	if t.copy != nil {
		p.Copy, p.Source, p.Target = t.copy.ID, t.job.Target, t.copy.Target
	}
	m.mu.Lock()
	m.pending[t.job.ID] = p
	if t.state == StateRunning {
		t.state = StateWaiting
	}
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.pending, t.job.ID)
		if t.state == StateWaiting {
			t.state = StateRunning
		}
		m.mu.Unlock()
	}()

	what := "A safety check tripped"
	if len(r.Findings) > 0 {
		what = r.Findings[0].Message
	}
	m.host.Notify(t.job.Owner, Notice{
		JobID:   t.job.ID,
		Level:   "warning",
		Title:   "A backup is waiting for you",
		Message: fmt.Sprintf("%s: %s. Open Backup Center to continue or cancel it.", t.job.Name, what),
	})

	timer := time.NewTimer(m.opts.DecisionTimeout)
	defer timer.Stop()
	select {
	case d := <-p.answer:
		return d
	case <-ctx.Done():
		return guard.Cancel
	case <-t.ctx.Done():
		return guard.Cancel
	case <-timer.C:
		if t.job.Unattended == "apply" {
			return guard.Apply
		}
		return guard.Cancel
	}
}

// Pending lists the runs waiting for a decision among the jobs keep accepts.
func (m *Manager) Pending(keep func(Job) bool) []Pending {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []Pending{}
	for _, p := range m.pending {
		j, ok := m.jobs[p.JobID]
		if ok && (keep == nil || keep(j)) {
			out = append(out, *p)
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Since.Before(out[b].Since) })
	return out
}

// Decide answers the waiting run of a job.
func (m *Manager) Decide(jobID string, d guard.Decision) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.pending[jobID]
	if !ok {
		return ErrPending
	}
	select {
	case p.answer <- d:
	default:
	}
	delete(m.pending, jobID)
	return nil
}

// OpenTarget opens the backup of a job for reading as its owner, for the
// web app's views of a target (run records on disk, the recycle area).
func (m *Manager) OpenTarget(ctx context.Context, jobID string) (*mirror.Target, func(), error) {
	m.mu.Lock()
	j, ok := m.jobs[jobID]
	m.mu.Unlock()
	if !ok {
		return nil, nil, ErrNoJob
	}
	tree, err := m.openTargetTree(ctx, j.Owner, j.Target, false)
	if err != nil {
		return nil, nil, err
	}
	t, err := mirror.Open(ctx, tree)
	if err != nil {
		tree.Close()
		return nil, nil, err
	}
	return t, func() { tree.Close() }, nil
}
