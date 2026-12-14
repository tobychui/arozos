package manager

import (
	"context"
	"errors"
	"fmt"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// Task kinds of versioned jobs.
const (
	TaskRestore = "restore" // copy files of a snapshot into a folder
	TaskRepair  = "repair"  // rebuild the repository's index
)

// StatusSuspect is a versioned run whose snapshot a safety check flagged.
// The snapshot is kept, and the last good one pinned.
const StatusSuspect = "suspect"

// pruneEvery is how often a versioned job frees the space of snapshots that
// retention removed.
const pruneEvery = 7 * 24 * time.Hour

// repoIdle is how long an unused repository stays open for the web app.
const repoIdle = 10 * time.Minute

// RestoreRequest says what a restore task copies where.
type RestoreRequest struct {
	Snapshot string   `json:"snapshot"`
	Paths    []string `json:"paths"`
	Base     string   `json:"base"`
	To       string   `json:"to"`       // virtual path of a folder of User
	Conflict string   `json:"conflict"` // keepBoth (default), overwrite or skip
	User     string   `json:"user"`     // who asked: the folder is written as them
}

// program names ArozOS in manifests and snapshots.
func (m *Manager) program() string {
	return "ArozOS Backup Center " + m.opts.Version
}

// BackupOptions are engine options for work outside a task, such as
// pinning or removing a snapshot from the web app.
func (m *Manager) BackupOptions() *backup.Options {
	return &backup.Options{
		Logger:   m.log,
		CacheDir: m.opts.CacheDir,
		Host:     m.opts.HostName,
		Clock:    m.opts.Clock,
		LockWait: m.opts.LockWait,
	}
}

// explainOpen turns a repository open error into a sentence.
func explainOpen(err error) error {
	switch {
	case errors.Is(err, backup.ErrNotABackup):
		return errors.New("the backup folder holds no backup")
	case errors.Is(err, repo.ErrNotRepository):
		return errors.New("the backup folder holds a mirror or sync backup, not versioned backups")
	case errors.Is(err, backup.ErrFormatTooNew):
		return errors.New("the backup folder holds a backup made by a newer version of ArozOS")
	}
	return fmt.Errorf("the backup cannot be read: %w", err)
}

// explainUnlock turns an unlock error into a sentence.
func explainUnlock(err error, saved bool) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, crypto.ErrWrongSecret) && saved:
		return errors.New("the saved passphrase no longer unlocks this backup; enter the current one in the backup's settings")
	case errors.Is(err, crypto.ErrWrongSecret):
		return errors.New("this passphrase or recovery kit does not unlock the backup")
	case errors.Is(err, repo.ErrWrongRepository):
		return errors.New("this recovery kit belongs to another backup")
	}
	return err
}

// givenSecret is the secret a job was added with, if any.
func givenSecret(j Job) (crypto.Secret, string, bool, error) {
	if j.RecoveryKit != "" {
		id, key, err := crypto.ParseRecoveryKit(j.RecoveryKit)
		if err != nil {
			return crypto.Secret{}, "", false, errors.New("this is not a recovery kit")
		}
		return crypto.Secret{Recovery: key}, id, true, nil
	}
	if j.Passphrase != "" {
		return crypto.Secret{Passphrase: j.Passphrase}, "", true, nil
	}
	return crypto.Secret{}, "", false, nil
}

// prepared is what preparing a versioned job's folder found or made.
type prepared struct {
	kit    string         // the recovery kit of a backup made just now
	secret *crypto.Secret // the secret to save, when one was given or made
	// adoptID is the job of the newest snapshot of an existing backup. A
	// job that adopts the backup takes this id when it is free, so its
	// runs continue the old job's snapshots: compared with them, kept by
	// the same retention.
	adoptID string
}

// adoptID returns the job id of the newest snapshot, if it looks like one.
func adoptID(ctx context.Context, r *repo.Repository) string {
	snaps, err := r.Snapshots(ctx)
	if err != nil || len(snaps) == 0 {
		return ""
	}
	id := snaps[len(snaps)-1].Job
	if len(id) != 16 {
		return ""
	}
	for _, c := range id {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return ""
		}
	}
	return id
}

// prepareVersioned opens the repository in tree, or makes one there.
func (m *Manager) prepareVersioned(ctx context.Context, tree backend.Tree, j Job) (prepared, error) {
	r, err := repo.Open(ctx, tree)
	if err == nil {
		if !r.Encrypted() {
			if j.Versioned.Encrypted {
				return prepared{}, errors.New("the backup folder holds a backup without encryption; pick another folder, or turn encryption off to keep using it")
			}
			return prepared{adoptID: adoptID(ctx, r)}, nil
		}
		if !j.Versioned.Encrypted {
			return prepared{}, errors.New("the backup folder holds an encrypted backup; turn encryption on and enter its passphrase to keep using it")
		}
		sec, kitRepo, given, err := givenSecret(j)
		if err != nil {
			return prepared{}, err
		}
		if !given {
			// An existing job whose source changed: its saved secret.
			if saved, serr := m.secretOf(j.ID); serr == nil {
				return prepared{}, explainUnlock(r.Unlock(ctx, saved, ""), true)
			}
			return prepared{}, errors.New("the backup folder holds an encrypted backup: enter its passphrase or recovery kit")
		}
		if err := r.Unlock(ctx, sec, kitRepo); err != nil {
			return prepared{}, explainUnlock(err, false)
		}
		return prepared{secret: &sec, adoptID: adoptID(ctx, r)}, nil
	}
	if !errors.Is(err, backup.ErrNotABackup) {
		if errors.Is(err, repo.ErrNotRepository) {
			return prepared{}, errors.New("the backup folder holds a mirror or sync backup; pick another folder")
		}
		return prepared{}, explainOpen(err)
	}
	return m.createRepo(ctx, tree, j, j.UseNonEmpty)
}

// createRepo makes a new repository for a job.
func (m *Manager) createRepo(ctx context.Context, tree backend.Tree, j Job, allowNonEmpty bool) (prepared, error) {
	co := repo.CreateOptions{
		Label:         j.Name,
		CreatedBy:     m.program(),
		AllowNonEmpty: allowNonEmpty,
		Clock:         m.opts.Clock,
		Argon2:        m.opts.Argon2,
	}
	if j.Versioned.Encrypted {
		if len([]rune(j.Passphrase)) < minPassphrase {
			return prepared{}, fmt.Errorf("choose a passphrase of at least %d characters", minPassphrase)
		}
		if err := crypto.CheckPassphrase(j.Passphrase); err != nil {
			return prepared{}, err
		}
		co.Passphrase = j.Passphrase
	}
	cr, err := repo.Create(ctx, tree, co)
	if errors.Is(err, repo.ErrNotEmpty) {
		return prepared{}, errors.New("the backup folder already has files in it; pick an empty folder, or allow using a folder that has files")
	}
	if err != nil {
		return prepared{}, err
	}
	if !j.Versioned.Encrypted {
		return prepared{}, nil
	}
	return prepared{kit: cr.RecoveryKit, secret: &crypto.Secret{Passphrase: j.Passphrase}}, nil
}

// openRepo opens a versioned job's repository as its owner and unlocks it
// with the saved secret.
func (m *Manager) openRepo(ctx context.Context, j Job, write bool) (*repo.Repository, backend.Tree, error) {
	if j.Kind != KindVersioned {
		return nil, nil, errors.New("this backup keeps no snapshots")
	}
	dst, err := m.host.Resolve(j.Owner, j.Target)
	if err != nil {
		return nil, nil, fmt.Errorf("the backup folder cannot be used: %w", err)
	}
	var tree backend.Tree
	if write {
		tree, err = adapter.OpenTarget(dst.Folder, dst.Access, dst.Quota)
	} else {
		tree, err = adapter.OpenTargetReadOnly(dst.Folder, dst.Access)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("the backup folder cannot be opened: %w", err)
	}
	r, err := repo.Open(ctx, tree)
	if err != nil {
		tree.Close()
		return nil, nil, explainOpen(err)
	}
	if err := m.unlockSaved(ctx, r, j); err != nil {
		tree.Close()
		return nil, nil, err
	}
	return r, tree, nil
}

func (m *Manager) unlockSaved(ctx context.Context, r *repo.Repository, j Job) error {
	if !r.Encrypted() {
		return nil
	}
	sec, err := m.secretOf(j.ID)
	if err != nil {
		return err
	}
	return explainUnlock(r.Unlock(ctx, sec, ""), true)
}

// backupVersioned runs one versioned backup: a snapshot, then retention,
// then once a week a prune.
func (m *Manager) backupVersioned(t *task, rec *RunRecord) {
	ctx := t.ctx
	j := t.job
	src, dst, err := m.resolveBoth(j)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	s, err := adapter.OpenSource(src.Folder, src.Access)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the folder to back up cannot be read: %w", err))
		return
	}
	defer s.Close()
	tree, err := adapter.OpenTarget(dst.Folder, dst.Access, dst.Quota)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the backup folder cannot be written: %w", err))
		return
	}
	defer tree.Close()
	r, err := repo.Open(ctx, tree)
	if errors.Is(err, backup.ErrNotABackup) {
		// The folder lost its backup, such as a reformatted disk: start a
		// new one there, but only in an empty folder.
		jj := j
		if j.Versioned.Encrypted {
			sec, serr := m.secretOf(j.ID)
			if serr != nil || sec.Passphrase == "" {
				m.failure(t, rec, errors.New("the backup folder no longer holds this backup; enter a passphrase in the backup's settings to start a new one there"))
				return
			}
			jj.Passphrase = sec.Passphrase
		}
		if _, cerr := m.createRepo(ctx, tree, jj, false); cerr != nil {
			m.failure(t, rec, fmt.Errorf("the backup folder no longer holds this backup, and a new one cannot start there: %w", cerr))
			return
		}
		msg := "The backup folder no longer held this backup, so a new one was started there"
		if j.Versioned.Encrypted {
			msg += "; make a new recovery kit for it in the backup's settings"
		}
		rec.Warnings = append(rec.Warnings, msg)
		r, err = repo.Open(ctx, tree)
	}
	if err != nil {
		m.failure(t, rec, explainOpen(err))
		return
	}
	if err := m.unlockSaved(ctx, r, j); err != nil {
		m.failure(t, rec, err)
		return
	}
	opts := m.engineOptions(t)
	opts.Decide = nil // versioned runs never wait: a suspect snapshot is kept and flagged
	res, err := r.Backup(ctx, s, opts, repo.BackupOptions{
		Job:        j.ID,
		Label:      j.Name,
		Source:     j.Source,
		Program:    m.program(),
		Exclude:    j.Versioned.Exclude,
		Limits:     j.Limits,
		RehashDays: j.Versioned.RehashDays,
	})
	if err != nil || res == nil || res.Snapshot == nil {
		if err == nil {
			err = errors.New("the run made no snapshot")
		}
		m.failure(t, rec, err)
		return
	}
	snap := res.Snapshot
	st := snap.Stats
	rec.Run = res.Run
	rec.Snapshot = snap.ID.String()
	rec.Stats = &st
	rec.Counts = mirror.Counts{Copied: st.New, Replaced: st.Changed, Removed: st.Removed, Unchanged: st.Unchanged, Failed: st.Errors, BytesCopied: st.AddedBytes}
	rec.Guard = res.Guard
	for _, e := range res.Errors {
		if len(rec.Errors) >= maxRecordedErrors {
			break
		}
		rec.Errors = append(rec.Errors, mirror.FileError{Path: e.Path, Message: e.Message, Err: e.Err})
	}
	rec.Status = string(mirror.StatusOK)
	if st.Errors > 0 {
		rec.Status = string(mirror.StatusErrors)
	}
	if snap.Suspect {
		rec.Status = StatusSuspect
		if res.Pinned != "" {
			rec.Warnings = append(rec.Warnings, "The last good snapshot was pinned, so it is kept until you unpin it")
		}
		// Keep every snapshot while something looks wrong.
		return
	}
	if !j.Versioned.Retention.Empty() {
		ds, err := r.ApplyPolicy(ctx, opts, j.Versioned.Retention, time.Local, nil)
		if err != nil {
			rec.Warnings = append(rec.Warnings, "Old snapshots could not be removed: "+err.Error())
		}
		for _, d := range ds {
			if !d.Keep {
				rec.Forgotten++
			}
		}
	}
	m.mu.Lock()
	last := m.st.state(j.ID).LastPrune
	m.mu.Unlock()
	if m.now().Sub(last) >= pruneEvery && ctx.Err() == nil {
		pr, err := r.Prune(ctx, opts, repo.PruneOptions{})
		if err != nil {
			rec.Warnings = append(rec.Warnings, "The space of removed snapshots could not be freed: "+err.Error())
		} else {
			rec.Prune = pr
		}
	}
	m.refreshRepo(j.ID)
}

// verifyVersioned checks a repository. A full check (mark) reads every
// pack; a normal one a tenth of them, picked at random.
func (m *Manager) verifyVersioned(t *task, rec *RunRecord) {
	r, tree, err := m.openRepo(t.ctx, t.job, false)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer tree.Close()
	co := repo.CheckOptions{ReadData: 0.1}
	if t.mark {
		co.ReadData = 1
	}
	res, err := r.Check(t.ctx, m.engineOptions(t), co)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	rec.Check = res
	damaged := int64(len(res.DamagedPacks) + len(res.DamagedSnapshots) + len(res.DamagedObjects))
	missing := int64(len(res.MissingPacks) + res.MissingBlobs)
	sum := &VerifySummary{
		Files:   int64(res.Packs),
		OK:      int64(res.Packs) - int64(len(res.DamagedPacks)+len(res.MissingPacks)),
		Damaged: damaged,
		Missing: missing,
		Errors:  len(res.Errors),
	}
	for _, list := range [][]string{res.DamagedSnapshots, res.DamagedPacks, res.MissingPacks, res.DamagedObjects, res.Errors} {
		for _, p := range list {
			if len(sum.Examples) < 20 {
				sum.Examples = append(sum.Examples, p)
			}
		}
	}
	rec.Verify = sum
	if res.Clean() {
		rec.Status = StatusVerified
	} else {
		rec.Status = StatusDamaged
	}
}

// repairVersioned rebuilds a repository's index from its packs.
func (m *Manager) repairVersioned(t *task, rec *RunRecord) {
	r, tree, err := m.openRepo(t.ctx, t.job, true)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer tree.Close()
	res, err := r.RebuildIndex(t.ctx, m.engineOptions(t))
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	rec.Repair = res
	rec.Status = string(mirror.StatusOK)
	if len(res.Damaged) > 0 {
		rec.Status = string(mirror.StatusErrors)
	}
	m.invalidateRepo(t.job.ID)
}

// restore copies files of a snapshot into a folder of the user who asked.
func (m *Manager) restore(t *task, rec *RunRecord) {
	ctx := t.ctx
	req := t.restore
	r, tree, err := m.openRepo(ctx, t.job, false)
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	defer tree.Close()
	s, err := r.FindSnapshot(ctx, req.Snapshot)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the snapshot cannot be found: %w", err))
		return
	}
	rec.Snapshot = s.ID.String()
	rec.RestoreTo = req.To
	rec.Target = req.To
	dst, err := m.host.Resolve(req.User, req.To)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the folder to restore into cannot be used: %w", err))
		return
	}
	out, err := adapter.OpenTarget(dst.Folder, dst.Access, dst.Quota)
	if err != nil {
		m.failure(t, rec, fmt.Errorf("the folder to restore into cannot be written: %w", err))
		return
	}
	defer out.Close()
	res, err := r.Restore(ctx, s, out, m.engineOptions(t), repo.RestoreOptions{
		Paths:    req.Paths,
		Base:     req.Base,
		Conflict: repo.Conflict(req.Conflict),
	})
	if err != nil {
		m.failure(t, rec, err)
		return
	}
	rec.Restore = res
	rec.Counts = mirror.Counts{Copied: res.Files, Unchanged: res.Unchanged, Skipped: res.Skipped, Failed: int64(len(res.Errors)), BytesCopied: res.Bytes}
	for _, e := range res.Errors {
		if len(rec.Errors) >= maxRecordedErrors {
			break
		}
		rec.Errors = append(rec.Errors, mirror.FileError{Path: e.Path, Message: e.Message, Err: e.Err})
	}
	rec.Status = string(mirror.StatusOK)
	if len(res.Errors) > 0 {
		rec.Status = string(mirror.StatusErrors)
	}
}

// RestoreNow queues a restore from a job's snapshot. The caller checked
// that req.User may see the job; the destination is checked as req.User.
func (m *Manager) RestoreNow(jobID string, req RestoreRequest) error {
	m.mu.Lock()
	j, ok := m.jobs[jobID]
	m.mu.Unlock()
	if !ok {
		return ErrNoJob
	}
	if j.Kind != KindVersioned {
		return errors.New("this backup keeps no snapshots")
	}
	switch repo.Conflict(req.Conflict) {
	case "":
		req.Conflict = string(repo.KeepBoth)
	case repo.KeepBoth, repo.Overwrite, repo.Skip:
	default:
		return fmt.Errorf("unknown conflict policy %q", req.Conflict)
	}
	req.To = cleanVPath(req.To)
	if req.Snapshot == "" || req.User == "" || !containsDrive(req.To) {
		return errors.New("pick a snapshot and a folder to restore into")
	}
	if overlaps(req.To, j.Target) {
		return errors.New("files cannot be restored into the backup folder")
	}
	if len(req.Paths) > 10000 {
		return errors.New("pick at most 10,000 files and folders")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.enqueueLocked(jobID, TaskRestore, TriggerManual, false, &req)
}

func containsDrive(p string) bool {
	_, _, ok := cutDrive(p)
	return ok
}

func cutDrive(p string) (string, string, bool) {
	for i := 0; i+1 < len(p); i++ {
		if p[i] == ':' && p[i+1] == '/' {
			return p[:i], p[i+2:], i > 0
		}
	}
	return "", "", false
}

// RepairNow queues a rebuild of a versioned job's index.
func (m *Manager) RepairNow(jobID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[jobID]
	if !ok {
		return ErrNoJob
	}
	if j.Kind != KindVersioned {
		return errors.New("only versioned backups have an index to repair")
	}
	return m.enqueueLocked(jobID, TaskRepair, TriggerManual, false, nil)
}

// --- keys ----------------------------------------------------------------------

// SetSecret saves the passphrase or recovery kit of an encrypted job again,
// after checking that it unlocks the backup.
func (m *Manager) SetSecret(ctx context.Context, jobID, passphrase, kit string) error {
	j, err := m.jobOf(jobID)
	if err != nil {
		return err
	}
	if j.Kind != KindVersioned || !j.Versioned.Encrypted {
		return errors.New("this backup is not encrypted")
	}
	j.Passphrase, j.RecoveryKit = passphrase, kit
	sec, kitRepo, given, err := givenSecret(j)
	if err != nil {
		return err
	}
	if !given {
		return errors.New("enter the passphrase or the recovery kit")
	}
	dst, err := m.host.Resolve(j.Owner, j.Target)
	if err != nil {
		return fmt.Errorf("the backup folder cannot be used: %w", err)
	}
	tree, err := adapter.OpenTargetReadOnly(dst.Folder, dst.Access)
	if err != nil {
		return fmt.Errorf("the backup folder cannot be opened: %w", err)
	}
	defer tree.Close()
	r, err := repo.Open(ctx, tree)
	if err != nil {
		return explainOpen(err)
	}
	if err := r.Unlock(ctx, sec, kitRepo); err != nil {
		return explainUnlock(err, false)
	}
	if err := m.putSecret(jobID, sec); err != nil {
		return err
	}
	m.invalidateRepo(jobID)
	return nil
}

// ChangePassphrase sets a new passphrase on an encrypted job's backup and
// saves it. The recovery kit keeps working.
func (m *Manager) ChangePassphrase(ctx context.Context, jobID, passphrase string) error {
	j, err := m.jobOf(jobID)
	if err != nil {
		return err
	}
	if j.Kind != KindVersioned || !j.Versioned.Encrypted {
		return errors.New("this backup is not encrypted")
	}
	if len([]rune(passphrase)) < minPassphrase {
		return fmt.Errorf("choose a passphrase of at least %d characters", minPassphrase)
	}
	if err := crypto.CheckPassphrase(passphrase); err != nil {
		return err
	}
	r, tree, err := m.openRepo(ctx, j, true)
	if err != nil {
		return err
	}
	defer tree.Close()
	params := m.opts.Argon2
	if params == (crypto.Argon2Params{}) {
		params = crypto.DefaultArgon2
	}
	if err := r.ChangePassphrase(ctx, m.BackupOptions(), passphrase, params); err != nil {
		if errors.Is(err, lock.ErrLocked) {
			return errors.New("the backup is busy; try again when its run has finished")
		}
		return err
	}
	if err := m.putSecret(jobID, crypto.Secret{Passphrase: passphrase}); err != nil {
		return err
	}
	m.invalidateRepo(jobID)
	return nil
}

// NewRecoveryKit replaces the recovery kit of an encrypted job's backup and
// returns the new kit, which is shown once and never stored here.
func (m *Manager) NewRecoveryKit(ctx context.Context, jobID string) (string, error) {
	j, err := m.jobOf(jobID)
	if err != nil {
		return "", err
	}
	if j.Kind != KindVersioned || !j.Versioned.Encrypted {
		return "", errors.New("this backup is not encrypted")
	}
	r, tree, err := m.openRepo(ctx, j, true)
	if err != nil {
		return "", err
	}
	defer tree.Close()
	_, kit, err := r.NewRecoveryKit(ctx, m.BackupOptions())
	if err != nil {
		if errors.Is(err, lock.ErrLocked) {
			return "", errors.New("the backup is busy; try again when its run has finished")
		}
		return "", err
	}
	// A job unlocked by the old kit now needs the new one.
	if sec, err := m.secretOf(jobID); err == nil && sec.Passphrase == "" {
		_, key, _ := crypto.ParseRecoveryKit(kit)
		m.putSecret(jobID, crypto.Secret{Recovery: key})
	}
	m.invalidateRepo(jobID)
	return kit, nil
}

// --- inspecting a folder --------------------------------------------------------

// Inspection describes the backup in a folder, for adding an existing
// backup as a job after a server was lost.
type Inspection struct {
	ID        string    `json:"id"`
	Label     string    `json:"label"`
	Kind      string    `json:"kind"`
	Created   time.Time `json:"created"`
	CreatedBy string    `json:"createdBy"`
	Encrypted bool      `json:"encrypted"`
	Unlocked  bool      `json:"unlocked"`
	Snapshots int       `json:"snapshots"`
	// Latest is known once the backup is unlocked (or not encrypted).
	Latest *repo.Snapshot `json:"-"`
	// UsedBy names a job of this server that already uses the folder.
	UsedBy string `json:"usedBy,omitempty"`
}

// Inspect looks at the backup in a folder as user. An encrypted backup is
// unlocked when a passphrase or kit is given.
func (m *Manager) Inspect(ctx context.Context, user, vpath, passphrase, kit string) (*Inspection, error) {
	loc, err := m.host.Resolve(user, vpath)
	if err != nil {
		return nil, err
	}
	tree, err := adapter.OpenTargetReadOnly(loc.Folder, loc.Access)
	if err != nil {
		return nil, err
	}
	defer tree.Close()
	man, err := backup.ReadManifest(ctx, tree)
	if err != nil {
		return nil, explainOpen(err)
	}
	in := &Inspection{ID: man.ID, Label: man.Label, Kind: string(man.Kind), Created: man.Created, CreatedBy: man.CreatedBy}
	m.mu.Lock()
	for _, j := range m.jobs {
		if overlaps(j.Target, vpath) {
			in.UsedBy = j.Name
		}
	}
	m.mu.Unlock()
	if man.Kind != backup.KindRepository {
		return in, nil
	}
	r, err := repo.Open(ctx, tree)
	if err != nil {
		return nil, explainOpen(err)
	}
	in.Encrypted = r.Encrypted()
	if in.Snapshots, err = r.CountSnapshots(ctx); err != nil {
		return nil, err
	}
	if in.Encrypted {
		sec, kitRepo, given, err := givenSecret(Job{Passphrase: passphrase, RecoveryKit: kit})
		if err != nil {
			return nil, err
		}
		if !given {
			return in, nil
		}
		if err := r.Unlock(ctx, sec, kitRepo); err != nil {
			return nil, explainUnlock(err, false)
		}
	}
	in.Unlocked = true
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	if len(snaps) > 0 {
		in.Latest = snaps[len(snaps)-1]
	}
	return in, nil
}

// --- open repositories for the web app ----------------------------------------------

// repoEntry is a repository kept open for browsing.
type repoEntry struct {
	r      *repo.Repository
	tree   backend.Tree
	loaded time.Time // when the index was last read
	used   time.Time
	refs   int
	dead   bool // closed when the last user releases it
}

// Repository returns a job's repository, unlocked, for reading and for
// pins and removals. Call release when done. Repositories stay open for a
// while, so browsing does not derive the key again on every request.
func (m *Manager) Repository(ctx context.Context, jobID string) (*repo.Repository, func(), error) {
	m.mu.Lock()
	j, ok := m.jobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, nil, ErrNoJob
	}
	e := m.repos[jobID]
	if e != nil && !e.dead {
		e.refs++
		e.used = m.now()
		stale := m.st.state(jobID).LastFinished.After(e.loaded)
		if stale {
			e.loaded = m.now()
		}
		m.mu.Unlock()
		if stale {
			e.r.LoadIndex(ctx)
		}
		return e.r, m.releaser(e), nil
	}
	m.mu.Unlock()

	r, tree, err := m.openRepo(ctx, j, true)
	if err != nil {
		var rerr error
		if r, tree, rerr = m.openRepo(ctx, j, false); rerr != nil {
			return nil, nil, err
		}
	}
	e = &repoEntry{r: r, tree: tree, loaded: m.now(), used: m.now(), refs: 1}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		tree.Close()
		return nil, nil, ErrClosed
	}
	if old := m.repos[jobID]; old != nil && !old.dead {
		// Another request opened it meanwhile.
		old.refs++
		m.mu.Unlock()
		tree.Close()
		return old.r, m.releaser(old), nil
	}
	m.repos[jobID] = e
	m.mu.Unlock()
	return r, m.releaser(e), nil
}

func (m *Manager) releaser(e *repoEntry) func() {
	done := false
	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if done {
			return
		}
		done = true
		e.refs--
		if e.dead && e.refs == 0 {
			e.tree.Close()
		}
	}
}

// invalidateRepo closes a job's open repository, so the next request opens
// it again (after its key or index changed).
func (m *Manager) invalidateRepo(jobID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dropRepoLocked(jobID)
}

func (m *Manager) dropRepoLocked(jobID string) {
	e := m.repos[jobID]
	if e == nil {
		return
	}
	delete(m.repos, jobID)
	e.dead = true
	if e.refs == 0 {
		e.tree.Close()
	}
}

// refreshRepo makes an open repository read its index and snapshots again.
func (m *Manager) refreshRepo(jobID string) {
	m.mu.Lock()
	if e := m.repos[jobID]; e != nil {
		e.loaded = time.Time{}
	}
	m.mu.Unlock()
	if m.opts.SnapshotsChanged != nil {
		m.opts.SnapshotsChanged(jobID)
	}
}

// closeIdleRepos closes repositories nobody used for a while.
func (m *Manager) closeIdleRepos() {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	for id, e := range m.repos {
		if e.refs == 0 && now.Sub(e.used) > repoIdle {
			m.dropRepoLocked(id)
		}
	}
}

// ParseSnapshotID checks a snapshot id from a request.
func ParseSnapshotID(s string) (pack.ID, error) {
	return pack.ParseID(s)
}
