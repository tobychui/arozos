// Package manager runs the Backup Center inside ArozOS: jobs and their
// schedules, a queue with a few workers, the run history, guard decisions
// that wait for the owner, and notifications.
//
// It is the only part of mod/backup that may import the rest of ArozOS.
// ArozOS itself reaches it through a Host (drives, permissions,
// notifications) that src/backup.go provides, so the manager can be tested
// with folders on disk and no server.
//
// Jobs live in system/backup/backup.db, never ao.db. Permission rules
// (which jobs a user may see or change) are the endpoints' business; what a
// job may read or write is checked by the adapters on every call, as the
// job's owner.
package manager

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"sync"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/manager/adapter"
	"imuslab.com/arozos/mod/backup/manager/peer"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/cluster/acn"
)

// Host is what the manager needs from ArozOS.
type Host interface {
	// Resolve turns a virtual path of a user into a drive folder and the
	// checks the adapters make on every call. It fails when the drive is
	// not mounted or the user may not use it.
	Resolve(owner, vpath string) (Location, error)
	// Notify tells a user something about their backups.
	Notify(owner string, n Notice)
}

// Location is a folder of a drive as seen by one user.
type Location struct {
	Folder adapter.Folder
	Access adapter.Access
	Quota  adapter.Quota // nil: writes are not charged
	Drive  string        // the drive's name, for messages
}

// Notice is a notification about a job.
type Notice struct {
	JobID   string
	Title   string
	Message string
	Level   string // "info", "warning" or "error"
}

// Options configure a Manager.
type Options struct {
	// DataDir holds backup.db, such as system/backup.
	DataDir string
	Host    Host
	// Logger receives the manager's and the engine's log records.
	Logger *slog.Logger
	// HostName names this server in run records and locks on targets.
	HostName string
	// CacheDir is where runs keep temporary files ("" for the system's).
	// New makes it when it does not exist.
	CacheDir string
	// Clock returns the time; nil is time.Now.
	Clock func() time.Time
	// Tick is how often schedules are checked; 0 is 30 seconds.
	Tick time.Duration
	// DecisionTimeout is how long a run waits for a guard decision before
	// the job's unattended answer applies; 0 is 24 hours.
	DecisionTimeout time.Duration
	// LockWait is passed to the engine (see backup.Options); tests lower it.
	LockWait time.Duration
	// Version names the program in new targets' manifests.
	Version string
	// Argon2 derives keys of new passphrases; zero takes the engine's
	// default. Tests lower it.
	Argon2 crypto.Argon2Params
	// SnapshotsChanged, when set, is called after a run of a versioned job
	// added or removed snapshots.
	SnapshotsChanged func(jobID string)
	// Dial returns how a user's remotes connect; nil, or a nil result,
	// dials directly. ArozOS keeps non-admins off the local network here.
	// A shared remote connects as its owner.
	Dial func(user string) DialFunc
	// HealthEvery is how often the disks are asked how they are doing and
	// the free space of backup drives is read; 0 is 6 hours.
	HealthEvery time.Duration
	// Watch follows folders of live jobs (live.go); nil takes the
	// system's change notifications where there are any.
	Watch WatchFunc
}

// Errors of the manager.
var (
	ErrNoJob   = errors.New("no such backup job")
	ErrBusy    = errors.New("this backup is already queued or running")
	ErrIdle    = errors.New("this backup is not running")
	ErrClosed  = errors.New("the backup manager has stopped")
	ErrPending = errors.New("no decision is waiting under this id")
)

// Task states.
const (
	StateQueued    = "queued"
	StateRunning   = "running"
	StateWaiting   = "waiting" // a guard tripped; waiting for the owner
	StateCanceling = "canceling"
)

// Triggers.
const (
	TriggerManual   = "manual"
	TriggerSchedule = "schedule"
	// TriggerConnected: the job's backup drive was plugged in.
	TriggerConnected = "connected"
)

// Manager runs backup jobs.
type Manager struct {
	opts Options
	host Host
	st   *store
	seal *sealer
	log  *slog.Logger

	mu         sync.Mutex
	jobs       map[string]Job
	tasks      map[string]*task // queued or running, by job id
	queue      []*task
	pending    map[string]*Pending
	repos      map[string]*repoEntry // open for the web app, by job id
	remotes    map[string]Remote
	usage      map[string]int64         // bytes on shared remotes, by "<remote>/<user>"
	confirmed  map[moveKey]time.Time    // until when a saved secret may go to a new address
	present    map[string]bool          // drives of "connected" jobs seen at the last check
	waiting    map[string]string        // jobs due while a drive is missing: "source" or "target"
	live       map[string]*liveWatch    // watches of live jobs, by job id
	liveErr    map[string]string        // why a live job's folder is not watched
	disks      map[string]DiskReport    // by job id, from CheckDisks
	space      map[string]SpaceForecast // by job id, from CheckSpace
	sets       map[string]ParitySet
	setDrives  map[string]*foundDrives // what the drives of a set last looked like
	counting   map[string]*counter     // running counts of unprotected changes, by set id
	checking   bool                    // disks and space are being checked
	lastHealth time.Time
	aheadSeen  int // checks in a row that found a stored time in the future
	settings   Settings
	busy       int
	closed     bool
	seq        uint64 // run records keyed so far, for runKey

	vault        VaultSettings
	vaultPeers   map[string]peer.Peer
	vaultInvites map[string]vaultInvite // by hash of the secret
	vaultSrv     *peer.Server

	keyMu sync.Mutex
	key   *acn.NodeKey // this server's key for vaults, see peerKey

	stop chan struct{}
	wg   sync.WaitGroup
}

// task is a queued or running backup or verify of one job.
type task struct {
	key     string
	job     Job
	kind    string
	trigger string
	mark    bool // verify: record damaged copies (mirror) or read every pack (versioned)
	restore *RestoreRequest
	set     *ParitySet // a task of a parity set; job then only names it
	parity  ParityRequest
	copy    *Copy // a copy task: the copy it brings up to date
	// A live run looks at these source paths only (nil: everything).
	only    []string
	live    bool
	state   string
	queued  time.Time
	started time.Time
	ctx     context.Context
	cancel  context.CancelFunc

	phase    backup.Phase
	progress backup.Progress
	path     string
	warnings []string
}

// New opens the manager's database. Call Start to begin running jobs.
func New(opts Options) (*Manager, error) {
	if opts.Host == nil {
		return nil, errors.New("manager: no host")
	}
	if opts.DataDir == "" {
		return nil, errors.New("manager: no data folder")
	}
	if opts.Watch == nil && liveSupported {
		opts.Watch = watchFolder
	}
	if opts.Tick <= 0 {
		opts.Tick = 30 * time.Second
	}
	if opts.DecisionTimeout <= 0 {
		opts.DecisionTimeout = 24 * time.Hour
	}
	if opts.HealthEvery <= 0 {
		opts.HealthEvery = 6 * time.Hour
	}
	if opts.Version == "" {
		opts.Version = backup.Version
	}
	log := opts.Logger
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	if opts.CacheDir != "" {
		if err := os.MkdirAll(opts.CacheDir, 0o755); err != nil {
			return nil, fmt.Errorf("manager: cache folder: %w", err)
		}
	}
	st, err := openStore(opts.DataDir)
	if err != nil {
		return nil, err
	}
	seal, err := openSealer(opts.DataDir)
	if err != nil {
		st.close()
		return nil, err
	}
	m := &Manager{
		opts:     opts,
		host:     opts.Host,
		st:       st,
		seal:     seal,
		log:      log,
		jobs:     map[string]Job{},
		tasks:    map[string]*task{},
		pending:  map[string]*Pending{},
		repos:    map[string]*repoEntry{},
		remotes:  map[string]Remote{},
		usage:    map[string]int64{},
		present:  map[string]bool{},
		waiting:  map[string]string{},
		live:     map[string]*liveWatch{},
		liveErr:  map[string]string{},
		disks:    map[string]DiskReport{},
		space:    map[string]SpaceForecast{},
		settings: st.settings(),
		stop:     make(chan struct{}),

		sets:      map[string]ParitySet{},
		setDrives: map[string]*foundDrives{},
		confirmed: map[moveKey]time.Time{},
		counting:  map[string]*counter{},
	}
	jobs, err := st.jobs()
	if err != nil {
		st.close()
		return nil, err
	}
	for _, j := range jobs {
		m.jobs[j.ID] = j
	}
	if err := m.loadVault(); err != nil {
		st.close()
		return nil, err
	}
	if err := m.loadRemotes(); err != nil {
		st.close()
		return nil, err
	}
	sets, err := st.paritySets()
	if err != nil {
		st.close()
		return nil, err
	}
	for _, s := range sets {
		m.sets[s.ID] = s
	}
	return m, nil
}

func (m *Manager) now() time.Time {
	if m.opts.Clock != nil {
		return m.opts.Clock()
	}
	return time.Now()
}

// Start begins checking schedules. The first check comes one Tick later,
// so network drives have time to connect after a restart.
func (m *Manager) Start() {
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		t := time.NewTicker(m.opts.Tick)
		defer t.Stop()
		for {
			select {
			case <-m.stop:
				return
			case <-t.C:
				m.CheckSchedules()
				m.closeIdleRepos()
				m.checkHealthDue()
			}
		}
	}()
}

// checkHealthDue starts CheckDisks and CheckSpace in the background every
// HealthEvery, the first time at the first tick.
func (m *Manager) checkHealthDue() {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	if m.closed || m.checking || (!m.lastHealth.IsZero() && now.Sub(m.lastHealth).Abs() < m.opts.HealthEvery) {
		return
	}
	m.checking, m.lastHealth = true, now
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		m.CheckDisks()
		m.CheckSpace()
		m.mu.Lock()
		m.checking = false
		m.mu.Unlock()
	}()
}

// Close cancels every run, waits for them to stop and closes the database.
// Interrupted runs continue where they were at their next start.
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	close(m.stop)
	m.queue = nil
	for id, t := range m.tasks {
		if t.state == StateQueued {
			delete(m.tasks, id)
			continue
		}
		t.cancel()
	}
	for _, c := range m.counting {
		c.cancel()
	}
	watches := m.live
	m.live = map[string]*liveWatch{}
	m.mu.Unlock()
	for _, lw := range watches {
		lw.close()
	}
	m.wg.Wait()
	m.mu.Lock()
	for id := range m.repos {
		m.dropRepoLocked(id)
	}
	m.mu.Unlock()
	m.st.close()
	return nil
}

// runKey is the key of a run record. Keys sort by queue time, and runs
// queued at the same instant (a coarse clock) by the order they were queued
// in, which a random suffix could not promise.
func runKey(t time.Time, seq uint64) string {
	return t.UTC().Format("20060102T150405.000000000Z") + fmt.Sprintf("-%08d", seq%100000000)
}

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// --- jobs --------------------------------------------------------------------

// Job returns one job with its state.
func (m *Manager) Job(id string) (JobView, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[id]
	if !ok {
		return JobView{}, false
	}
	return m.viewLocked(j, m.now()), true
}

// Jobs lists the jobs that keep returns true for, by name.
func (m *Manager) Jobs(keep func(Job) bool) []JobView {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()
	out := []JobView{}
	for _, j := range m.jobs {
		if keep == nil || keep(j) {
			out = append(out, m.viewLocked(j, now))
		}
	}
	sort.Slice(out, func(a, b int) bool {
		if out[a].Name != out[b].Name {
			return out[a].Name < out[b].Name
		}
		return out[a].ID < out[b].ID
	})
	return out
}

// Add creates a job owned by j.Owner. The folders are checked as the owner
// and the backup folder is prepared (or an existing backup there adopted).
func (m *Manager) Add(ctx context.Context, j Job) (JobView, error) {
	if j.Owner == "" {
		return JobView{}, errors.New("a backup job needs an owner")
	}
	j.ID = newID()
	j.normalize()
	if err := j.Validate(); err != nil {
		return JobView{}, err
	}
	if j.Schedule.Type == ScheduleLive {
		if err := m.checkLiveSource(j); err != nil {
			return JobView{}, err
		}
	}
	v, err := m.add(ctx, j)
	if err == nil && j.Schedule.Type == ScheduleLive {
		v = m.afterLiveChange(v)
	}
	return v, err
}

func (m *Manager) add(ctx context.Context, j Job) (JobView, error) {
	prep, err := m.prepare(ctx, j)
	if err != nil {
		return JobView{}, err
	}
	now := m.now()
	j.Created, j.Updated = now, now
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return JobView{}, ErrClosed
	}
	if prep.adoptID != "" && !m.st.db.KeyExists(tableJobs, prep.adoptID) {
		if _, used := m.jobs[prep.adoptID]; !used {
			j.ID = prep.adoptID
		}
	}
	if err := m.st.putJob(j); err != nil {
		return JobView{}, err
	}
	if err := m.st.putState(j.ID, JobState{LastScheduled: now, LastPrune: now}); err != nil {
		return JobView{}, err
	}
	if prep.secret != nil {
		if err := m.putSecret(j.ID, *prep.secret); err != nil {
			m.st.deleteJob(j.ID)
			return JobView{}, err
		}
	}
	j.Passphrase, j.RecoveryKit = "", ""
	m.jobs[j.ID] = j
	m.log.Info("backup job created", "job", j.ID, "owner", j.Owner, "kind", j.Kind)
	v := m.viewLocked(j, now)
	v.RecoveryKit = prep.kit
	return v, nil
}

// Update changes a job. The owner, id and paused state stay (SetPaused
// changes that); a changed backup folder is prepared like a new one. A job
// cannot change while it runs.
func (m *Manager) Update(ctx context.Context, j Job) (JobView, error) {
	m.mu.Lock()
	old, ok := m.jobs[j.ID]
	_, busy := m.tasks[j.ID]
	m.mu.Unlock()
	if !ok {
		return JobView{}, ErrNoJob
	}
	if busy {
		return JobView{}, ErrBusy
	}
	j.Owner, j.Created, j.Paused, j.Copies = old.Owner, old.Created, old.Paused, old.Copies
	j.normalize()
	if err := j.Validate(); err != nil {
		return JobView{}, err
	}
	if j.Schedule.Type == ScheduleLive {
		if err := m.checkLiveSource(j); err != nil {
			return JobView{}, err
		}
	}
	v, err := m.update(ctx, j, old)
	if err == nil && (j.Schedule.Type == ScheduleLive || old.Schedule.Type == ScheduleLive) {
		v = m.afterLiveChange(v)
	}
	return v, err
}

func (m *Manager) update(ctx context.Context, j, old Job) (JobView, error) {
	if (j.Kind == KindVersioned) != (old.Kind == KindVersioned) {
		return JobView{}, errors.New("a backup cannot change between keeping snapshots and copying files; make a new backup instead")
	}
	targetChanged := cleanVPath(j.Target) != cleanVPath(old.Target)
	if j.Kind == KindVersioned && j.Versioned.Encrypted != old.Versioned.Encrypted && !targetChanged {
		return JobView{}, errors.New("encryption is chosen when a backup is made and cannot change; make a new backup instead")
	}
	var prep prepared
	if targetChanged || cleanVPath(j.Source) != cleanVPath(old.Source) || j.Kind != old.Kind {
		var err error
		if prep, err = m.prepare(ctx, j); err != nil {
			return JobView{}, err
		}
	}
	now := m.now()
	j.Updated = now
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, busy := m.tasks[j.ID]; busy {
		return JobView{}, ErrBusy
	}
	if prep.secret != nil {
		if err := m.putSecret(j.ID, *prep.secret); err != nil {
			return JobView{}, err
		}
	}
	j.Passphrase, j.RecoveryKit = "", ""
	if err := m.st.putJob(j); err != nil {
		return JobView{}, err
	}
	m.dropRepoLocked(j.ID)
	if targetChanged {
		delete(m.space, j.ID)
		delete(m.disks, j.ID)
		if err := m.st.deleteSpace(j.ID); err != nil {
			m.log.Warn("could not forget the free space of a job's old backup drive", "job", j.ID, "error", err)
		}
	}
	if scheduleChanged(old.Schedule, j.Schedule) {
		st := m.st.state(j.ID)
		st.LastScheduled = now
		if err := m.st.putState(j.ID, st); err != nil {
			return JobView{}, err
		}
	}
	m.jobs[j.ID] = j
	v := m.viewLocked(j, now)
	v.RecoveryKit = prep.kit
	return v, nil
}

func scheduleChanged(a, b Schedule) bool {
	if a.Type != b.Type || a.Every != b.Every || a.At != b.At || a.Cron != b.Cron || len(a.Days) != len(b.Days) {
		return true
	}
	for i := range a.Days {
		if a.Days[i] != b.Days[i] {
			return true
		}
	}
	return false
}

// Remove deletes a job and its history. The backup on the target stays,
// and can still be restored with arozbackup or adopted by a new job.
func (m *Manager) Remove(id string) error {
	m.mu.Lock()
	j, ok := m.jobs[id]
	if !ok {
		m.mu.Unlock()
		return ErrNoJob
	}
	if t, busy := m.tasks[id]; busy {
		m.cancelLocked(t)
	}
	delete(m.jobs, id)
	delete(m.waiting, id)
	delete(m.disks, id)
	delete(m.space, id)
	m.dropRepoLocked(id)
	m.deleteSecret(id)
	err := m.st.deleteJob(id)
	m.mu.Unlock()
	if j.Schedule.Type == ScheduleLive {
		m.syncLive()
	}
	if err != nil {
		return err
	}
	if err := m.st.deleteSpace(id); err != nil {
		m.log.Warn("could not forget a removed job's free space readings", "job", id, "error", err)
	}
	m.log.Info("backup job removed", "job", id, "owner", j.Owner)
	return m.st.deleteRuns(id)
}

// SetPaused stops or resumes a job's schedule. Run now still works.
func (m *Manager) SetPaused(id string, paused bool) error {
	defer m.syncLive() // after the unlock below
	m.mu.Lock()
	defer m.mu.Unlock()
	j, ok := m.jobs[id]
	if !ok {
		return ErrNoJob
	}
	j.Paused = paused
	j.Updated = m.now()
	if err := m.st.putJob(j); err != nil {
		return err
	}
	if !paused {
		// Resuming does not run everything that fell due while paused
		st := m.st.state(id)
		st.LastScheduled = m.now()
		if err := m.st.putState(id, st); err != nil {
			return err
		}
	}
	m.jobs[id] = j
	return nil
}

// --- running -------------------------------------------------------------------

// RunNow queues a backup of the job.
func (m *Manager) RunNow(id string) error {
	return m.enqueue(id, TaskBackup, TriggerManual, false)
}

// VerifyNow queues a check of the job's backup. For a mirror or sync job it
// compares the copies with their hash list, and with mark records damaged
// copies so the next run copies them again. For a versioned job it checks
// the repository, reading a tenth of the stored data, or with mark all of it.
func (m *Manager) VerifyNow(id string, mark bool) error {
	return m.enqueue(id, TaskVerify, TriggerManual, mark)
}

func (m *Manager) enqueue(id, kind, trigger string, mark bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.enqueueLocked(id, kind, trigger, mark, nil)
}

func (m *Manager) enqueueLocked(id, kind, trigger string, mark bool, restore *RestoreRequest) error {
	if m.closed {
		return ErrClosed
	}
	j, ok := m.jobs[id]
	if !ok {
		return ErrNoJob
	}
	return m.queueLocked(&task{job: j, kind: kind, trigger: trigger, mark: mark, restore: restore})
}

// queueLocked queues a task, one at a time per job or set.
func (m *Manager) queueLocked(t *task) error {
	if _, busy := m.tasks[t.job.ID]; busy {
		return ErrBusy
	}
	m.seq++
	t.key = runKey(m.now(), m.seq)
	t.state, t.queued = StateQueued, m.now()
	t.ctx, t.cancel = context.WithCancel(context.Background())
	m.tasks[t.job.ID] = t
	m.queue = append(m.queue, t)
	m.dispatchLocked()
	return nil
}

// dispatchLocked starts queued tasks while workers are free.
func (m *Manager) dispatchLocked() {
	for !m.closed && m.busy < m.settings.Workers && len(m.queue) > 0 {
		t := m.queue[0]
		m.queue = m.queue[1:]
		t.state = StateRunning
		t.started = m.now()
		m.busy++
		m.wg.Add(1)
		go m.runTask(t)
	}
}

// Cancel stops a queued or running task of the job. A run that waits for a
// guard decision is canceled as if the owner had answered Cancel.
func (m *Manager) Cancel(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[id]
	if !ok {
		return ErrIdle
	}
	m.cancelLocked(t)
	return nil
}

func (m *Manager) cancelLocked(t *task) {
	if t.state == StateQueued {
		for i, q := range m.queue {
			if q == t {
				m.queue = append(m.queue[:i], m.queue[i+1:]...)
				break
			}
		}
		delete(m.tasks, t.job.ID)
		t.cancel()
		return
	}
	t.state = StateCanceling
	t.cancel()
}

// CheckSchedules queues every job and parity set whose schedule or health
// check is due. Start calls it periodically; tests call it directly.
func (m *Manager) CheckSchedules() {
	m.fixClock()
	m.syncLive()
	m.checkTimed()
	m.checkLive()
	m.checkConnected()
	m.checkConnectedCopies()
	m.checkParity()
}

// checkTimed queues the jobs whose time came, and the health checks of
// jobs with no backup due. A run waits while a drive it needs is missing,
// and starts once the drive is back.
func (m *Manager) checkTimed() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	now := m.now()
	ids := make([]string, 0, len(m.jobs))
	for id := range m.jobs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		j := m.jobs[id]
		if j.Paused {
			delete(m.waiting, id)
			continue
		}
		if _, busy := m.tasks[id]; busy {
			continue
		}
		st := m.st.state(id)
		kind := ""
		if next := j.Schedule.Next(st.LastScheduled); !next.IsZero() && !now.Before(next) {
			kind = TaskBackup
		} else {
			delete(m.waiting, id)
			if c := m.copyDueLocked(j, st, now); c != nil {
				m.startCopyLocked(j, *c, TriggerSchedule, now)
				continue
			}
			kind = m.dueCheckLocked(j, st, now)
		}
		if kind == "" || !j.Schedule.InWindow(now) {
			continue
		}
		if why := m.unavailable(j); why != "" {
			if kind == TaskBackup {
				m.waiting[id] = why
			}
			continue
		}
		delete(m.waiting, id)
		switch kind {
		case TaskBackup:
			st.LastScheduled = now
		case TaskScrub:
			st.LastScrub = now
		case TaskDrill:
			st.LastDrill = now
		}
		if err := m.st.putState(id, st); err != nil {
			m.log.Warn("could not save a job's schedule state", "job", id, "error", err)
			continue
		}
		if err := m.enqueueLocked(id, kind, TriggerSchedule, false, nil); err != nil {
			m.log.Warn("could not queue a scheduled run", "job", id, "task", kind, "error", err)
		}
	}
}

// checkConnected queues "connected" jobs whose backup drive appeared since
// the last check, or stayed for their interval. A drive counts as there
// when the backup folder holds a backup, so another disk mounted under the
// same id does not start a run. After ArozOS starts, a drive that is
// already there counts as appearing.
func (m *Manager) checkConnected() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	var jobs []Job
	for _, j := range m.jobs {
		if j.Schedule.Type == ScheduleConnected {
			jobs = append(jobs, j)
		}
	}
	for id := range m.present {
		if j, ok := m.jobs[id]; !ok || j.Schedule.Type != ScheduleConnected {
			delete(m.present, id)
		}
	}
	m.mu.Unlock()
	sort.Slice(jobs, func(a, b int) bool { return jobs[a].ID < jobs[b].ID })
	for _, j := range jobs {
		here := m.targetPresent(j)
		m.mu.Lock()
		m.queueIfConnectedLocked(j, here)
		m.mu.Unlock()
	}
}

func (m *Manager) queueIfConnectedLocked(j Job, here bool) {
	was := m.present[j.ID]
	if !here {
		m.present[j.ID] = false
		return
	}
	if _, busy := m.tasks[j.ID]; busy || j.Paused || m.closed {
		m.present[j.ID] = true
		return
	}
	now := m.now()
	st := m.st.state(j.ID)
	every := time.Duration(j.Schedule.Every) * time.Minute
	due := !was || (every > 0 && !now.Before(st.LastScheduled.Add(every)))
	if !due {
		return
	}
	if !j.Schedule.InWindow(now) {
		return // stays "not seen", so it runs when the window opens
	}
	m.present[j.ID] = true
	st.LastScheduled = now
	if err := m.st.putState(j.ID, st); err != nil {
		m.log.Warn("could not save a job's schedule state", "job", j.ID, "error", err)
		return
	}
	if err := m.enqueueLocked(j.ID, TaskBackup, TriggerConnected, false, nil); err != nil {
		m.log.Warn("could not queue a backup for a connected drive", "job", j.ID, "error", err)
	}
}

// targetPresent reports whether a job's backup drive is there and holds a
// backup.
func (m *Manager) targetPresent(j Job) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s, err := m.openTarget(ctx, j.Owner, j.Target, false)
	if err != nil {
		return false
	}
	defer s.Close()
	_, err = backup.ReadManifest(ctx, s)
	return err == nil
}

// runTask runs one task on its own goroutine.
func (m *Manager) runTask(t *task) {
	defer m.wg.Done()
	if t.set != nil {
		m.runParity(t)
		return
	}
	rec := RunRecord{
		Key:     t.key,
		JobID:   t.job.ID,
		JobName: t.job.Name,
		Owner:   t.job.Owner,
		Task:    t.kind,
		Trigger: t.trigger,
		Started: t.started,
		Source:  t.job.Source,
		Target:  t.job.Target,
	}
	func() {
		defer func() {
			if r := recover(); r != nil {
				rec.Status = "failed"
				rec.Error = fmt.Sprintf("internal error: %v", r)
				m.log.Error("backup run panicked", "job", t.job.ID, "panic", fmt.Sprint(r))
			}
		}()
		versioned := t.job.Kind == KindVersioned
		switch {
		case t.kind == TaskCopy:
			m.copyBackup(t, &rec)
		case t.kind == TaskRestore:
			m.restore(t, &rec)
		case t.kind == TaskRepair || t.kind == TaskScrub:
			m.repairBackup(t, &rec)
		case t.kind == TaskDrill:
			m.drill(t, &rec)
		case t.kind == TaskVerify && versioned:
			m.verifyVersioned(t, &rec)
		case t.kind == TaskVerify:
			m.verify(t, &rec)
		case versioned:
			m.backupVersioned(t, &rec)
		default:
			m.backup(t, &rec)
		}
	}()
	rec.Finished = m.now()

	m.mu.Lock()
	rec.Warnings = append(rec.Warnings, t.warnings...)
	_, stillThere := m.jobs[t.job.ID]
	if stillThere {
		st := m.st.state(t.job.ID)
		rec = m.mergeLiveLocked(rec, st)
		if err := m.st.addRun(rec); err != nil {
			m.log.Warn("could not save a run record", "job", t.job.ID, "error", err)
		}
		m.liveRunEndedLocked(t, rec)
		// Restores say nothing about how the backup is doing. A repair reads
		// all of it, so it settles damage an earlier check found; health
		// checks and restore tests only add to it (noteDamage). Copies keep
		// their own state.
		switch {
		case rec.Task == TaskCopy:
			noteCopyRun(&st, rec)
		case rec.Task == TaskBackup || rec.Task == TaskVerify:
			st.LastRun, st.LastStatus = rec.Key, rec.Status
		case rec.Task != TaskRepair:
		case rec.Fix != nil && !rec.Fix.Clean():
			st.LastRun, st.LastStatus = rec.Key, StatusDamaged
		case rec.Fix != nil && st.LastStatus == StatusDamaged:
			st.LastRun, st.LastStatus = rec.Key, StatusVerified
		}
		noteDamage(&st, rec, t.job.Kind != KindVersioned || t.mark)
		if rec.Fix != nil && rec.Fix.RoundDone {
			st.ScrubRound = rec.Finished
		}
		// A restore test started by hand counts, so the scheduled one waits
		// its full interval after it.
		if rec.Task == TaskDrill && rec.Trigger == TriggerManual && rec.Started.After(st.LastDrill) {
			st.LastDrill = rec.Started
		}
		if rec.Task != TaskCopy {
			st.LastFinished = rec.Finished
		}
		if rec.Task == TaskBackup && (rec.Status == "ok" || rec.Status == "errors" || rec.Status == StatusSuspect) {
			st.LastSuccess = rec.Finished
			// Copies of a live job follow its full runs.
			if !rec.Partial {
				copiesAfterBackup(m.jobs[t.job.ID], &st)
			}
		}
		if rec.Prune != nil {
			st.LastPrune = rec.Finished
		}
		if err := m.st.putState(t.job.ID, st); err != nil {
			m.log.Warn("could not save a job's state", "job", t.job.ID, "error", err)
		}
	}
	delete(m.tasks, t.job.ID)
	m.busy--
	// A copy that waits for this backup starts at once, and so do changes
	// a live job collected meanwhile.
	if j, ok := m.jobs[t.job.ID]; ok && !j.Paused && !m.closed {
		now := m.now()
		if c := m.copyDueLocked(j, m.st.state(j.ID), now); c != nil {
			m.startCopyLocked(j, *c, TriggerSchedule, now)
		} else {
			m.checkLiveLocked()
		}
	}
	m.dispatchLocked()
	m.mu.Unlock()
	t.cancel()

	if stillThere {
		m.notifyRun(t.job, rec)
	}
}

// notifyRun sends the notification the job's level asks for.
func (m *Manager) notifyRun(j Job, r RunRecord) {
	n := Notice{JobID: j.ID, Level: "info"}
	switch r.Task {
	case TaskRestore:
		m.notifyRestore(j, r)
		return
	case TaskRepair:
		m.notifyRepair(j, r)
		return
	case TaskScrub, TaskDrill:
		m.notifyCheck(j, r)
		return
	case TaskCopy:
		m.notifyCopy(j, r)
		return
	}
	switch r.Status {
	case StatusSuspect:
		if j.Notify == NotifyNever {
			return
		}
		n.Level = "warning"
		n.Title = "A backup found something alarming"
		what := "A safety check tripped"
		if len(r.Guard.Findings) > 0 {
			what = r.Guard.Findings[0].Message
		}
		n.Message = fmt.Sprintf("%s: %s. The new snapshot was kept and marked, and the last good one pinned.", j.Name, what)
	case "ok", StatusVerified:
		if j.Notify != NotifyAlways {
			return
		}
		n.Title = "Backup finished"
		n.Message = fmt.Sprintf("%s finished: %d new, %d updated, %d removed.", j.Name, r.Counts.Copied, r.Counts.Replaced, r.Counts.Removed)
		if r.Task == TaskVerify {
			n.Title = "Backup checked"
			n.Message = fmt.Sprintf("Every file of %s checked out.", j.Name)
		}
	case "errors", StatusDamaged:
		if j.Notify != NotifyAlways && j.Notify != NotifyWarnings {
			return
		}
		n.Level = "warning"
		n.Title = "Backup finished with problems"
		n.Message = fmt.Sprintf("%s finished, but %d files could not be copied.", j.Name, r.Counts.Failed)
		if r.Task == TaskVerify && r.Verify != nil {
			n.Title = "Backup check found problems"
			n.Message = fmt.Sprintf("%s: %d damaged, %d changed and %d missing files.", j.Name, r.Verify.Damaged, r.Verify.Changed, r.Verify.Missing)
		}
	case "canceled", "dryRun":
		return
	default: // failed, stopped
		if j.Notify == NotifyNever {
			return
		}
		n.Level = "error"
		n.Title = "Backup failed"
		if r.Status == "stopped" {
			n.Title = "Backup stopped by a safety check"
		}
		n.Message = j.Name + ": " + r.Error
	}
	m.host.Notify(j.Owner, n)
}

// --- views -------------------------------------------------------------------

// JobView is a job with what the manager knows about it.
type JobView struct {
	Job
	State  JobState  `json:"state"`
	Next   time.Time `json:"next"` // next scheduled run; zero for none
	Health Health    `json:"health"`
	Task   *TaskView `json:"task,omitempty"`
	// Waiting names the drive a due run waits for: "source" or "target".
	Waiting string         `json:"waiting,omitempty"`
	Copies  []CopyView     `json:"copies,omitempty"`
	Live    *LiveView      `json:"live,omitempty"`
	Disks   *DiskReport    `json:"disks,omitempty"`
	Space   *SpaceForecast `json:"space,omitempty"`
	// RecoveryKit is set once, in the answer to the Add or Update that
	// made an encrypted backup.
	RecoveryKit string `json:"recoveryKit,omitempty"`
}

// Health is how a job is doing. Code is for the web app to translate;
// Reason is the same in English.
type Health struct {
	Level  string        `json:"level"` // ok, warning, error, paused, never
	Code   string        `json:"code"`
	Reason string        `json:"reason"`
	Age    time.Duration `json:"age,omitempty"` // since the last success
}

func (m *Manager) viewLocked(j Job, now time.Time) JobView {
	st := m.st.state(j.ID)
	v := JobView{Job: j, State: st, Health: health(j, st, now), Waiting: m.waiting[j.ID]}
	v.Copies = m.copyViewsLocked(j, st, now)
	v.Live = m.liveViewLocked(j)
	if rep, ok := m.disks[j.ID]; ok {
		v.Disks = &rep
	}
	if f, ok := m.space[j.ID]; ok {
		v.Space = &f
	}
	if !j.Paused {
		v.Next = j.Schedule.Next(st.LastScheduled)
		for _, h := range extraHealth(v) {
			if healthRank[h.Level] > healthRank[v.Health.Level] {
				h.Age = v.Health.Age
				v.Health = h
			}
		}
	}
	if t, ok := m.tasks[j.ID]; ok {
		tv := m.taskViewLocked(t)
		v.Task = &tv
	}
	return v
}

func health(j Job, st JobState, now time.Time) Health {
	if j.Paused {
		return Health{Level: "paused", Code: "paused", Reason: "Paused"}
	}
	var age time.Duration
	if !st.LastSuccess.IsZero() {
		age = since(now, st.LastSuccess)
	}
	if st.Damage != nil {
		if st.Damage.Task == TaskDrill {
			return Health{Level: "error", Code: "drillFailed", Reason: "A restore test failed", Age: age}
		}
		return Health{Level: "error", Code: "damaged", Reason: "The last check found damaged files", Age: age}
	}
	switch st.LastStatus {
	case "":
		return Health{Level: "never", Code: "never", Reason: "Has not run yet"}
	case "failed":
		return Health{Level: "error", Code: "failed", Reason: "The last run failed", Age: age}
	case "stopped":
		return Health{Level: "error", Code: "stopped", Reason: "A safety check stopped the last run", Age: age}
	case StatusDamaged:
		return Health{Level: "error", Code: "damaged", Reason: "The last check found damaged files", Age: age}
	case StatusSuspect:
		return Health{Level: "warning", Code: "suspect", Reason: "A safety check flagged the last snapshot", Age: age}
	}
	if st.LastSuccess.IsZero() {
		return Health{Level: "error", Code: "noSuccess", Reason: "No run has finished yet"}
	}
	if period := j.Schedule.Period(now); period > 0 {
		if age > 4*period+time.Hour {
			return Health{Level: "error", Code: "overdue", Reason: "No backup for a long time", Age: age}
		}
		if age > 2*period+time.Hour {
			return Health{Level: "warning", Code: "late", Reason: "The backup is late", Age: age}
		}
	}
	switch st.LastStatus {
	case "errors":
		return Health{Level: "warning", Code: "fileErrors", Reason: "Some files could not be copied", Age: age}
	case "canceled":
		return Health{Level: "warning", Code: "canceled", Reason: "The last run was canceled", Age: age}
	}
	return Health{Level: "ok", Code: "ok", Reason: "Up to date", Age: age}
}

// healthRank orders health levels by how much they need a look.
var healthRank = map[string]int{"ok": 0, "never": 1, "warning": 2, "error": 3}

// extraHealth lists what else than the runs makes a job need a look, most
// pressing first: its disks, a missing drive, and space.
func extraHealth(v JobView) []Health {
	var out []Health
	if d := v.Disks; d != nil {
		if d.Target != nil && d.Target.Status == DiskFailing {
			out = append(out, Health{Level: "error", Code: "targetFailing", Reason: "The backup disk says it is failing"})
		} else if d.Target != nil && d.Target.Status == DiskWarning {
			out = append(out, Health{Level: "warning", Code: "targetWorn", Reason: "The backup disk shows signs of wear"})
		}
		if d.Source != nil && d.Source.Status != DiskOK {
			out = append(out, Health{Level: "warning", Code: "sourceDisk", Reason: "The disk with the files reports a problem"})
		}
	}
	switch v.Waiting {
	case "target":
		out = append(out, Health{Level: "warning", Code: "waitTarget", Reason: "Waiting for the backup drive to be connected"})
	case "source":
		out = append(out, Health{Level: "warning", Code: "waitSource", Reason: "Waiting for the drive with the files to be connected"})
	}
	if v.Space != nil {
		if h := spaceHealth(*v.Space); h != nil {
			out = append(out, *h)
		}
	}
	if h := copiesHealth(v.Copies); h != nil {
		out = append(out, *h)
	}
	if v.Live != nil && v.Live.Error != "" {
		out = append(out, Health{Level: "warning", Code: "liveOff", Reason: "Changes are not followed: " + v.Live.Error})
	}
	return out
}

// TaskView is a queued or running task, for the web app and the desktop's
// background task panel.
type TaskView struct {
	JobID      string    `json:"jobId"`
	JobName    string    `json:"jobName"`
	Owner      string    `json:"owner"`
	Parity     bool      `json:"parity,omitempty"` // a task of a parity set
	Copy       string    `json:"copy,omitempty"`   // the copy a copy task brings up to date
	Kind       string    `json:"kind"`
	Trigger    string    `json:"trigger"`
	State      string    `json:"state"`
	Phase      string    `json:"phase,omitempty"`
	Percent    float64   `json:"percent"` // -1 when there is nothing to measure yet
	FilesDone  int64     `json:"filesDone"`
	FilesTotal int64     `json:"filesTotal"`
	BytesDone  int64     `json:"bytesDone"`
	BytesTotal int64     `json:"bytesTotal"`
	Path       string    `json:"path,omitempty"`
	Queued     time.Time `json:"queued"`
	Started    time.Time `json:"started"`
	Source     string    `json:"source"`
	Target     string    `json:"target"`
}

func (m *Manager) taskViewLocked(t *task) TaskView {
	v := TaskView{
		JobID:      t.job.ID,
		JobName:    t.job.Name,
		Owner:      t.job.Owner,
		Parity:     t.set != nil,
		Kind:       t.kind,
		Trigger:    t.trigger,
		State:      t.state,
		Phase:      string(t.phase),
		Percent:    -1,
		FilesDone:  t.progress.FilesDone,
		FilesTotal: t.progress.FilesTotal,
		BytesDone:  t.progress.BytesDone,
		BytesTotal: t.progress.BytesTotal,
		Path:       t.path,
		Queued:     t.queued,
		Started:    t.started,
		Source:     t.job.Source,
		Target:     t.job.Target,
	}
	if t.state == StateQueued {
		v.Started = time.Time{}
	}
	if t.copy != nil {
		v.Copy, v.Source, v.Target = t.copy.ID, t.job.Target, t.copy.Target
	}
	p := t.progress
	switch {
	case p.BytesTotal > 0:
		v.Percent = 100 * float64(p.BytesDone) / float64(p.BytesTotal)
	case p.FilesTotal > 0:
		v.Percent = 100 * float64(p.FilesDone) / float64(p.FilesTotal)
	case t.phase == backup.PhaseCommit:
		v.Percent = 100
	}
	if v.Percent > 100 {
		v.Percent = 100
	}
	return v
}

// Tasks lists queued and running tasks of the jobs keep accepts, running
// first.
func (m *Manager) Tasks(keep func(Job) bool) []TaskView {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []TaskView{}
	for _, t := range m.tasks {
		if keep == nil || keep(t.job) {
			out = append(out, m.taskViewLocked(t))
		}
	}
	sort.Slice(out, func(a, b int) bool {
		qa, qb := out[a].State == StateQueued, out[b].State == StateQueued
		if qa != qb {
			return !qa
		}
		return out[a].Queued.Before(out[b].Queued)
	})
	return out
}

// Runs lists run records, newest first: of one job, or with jobID "" of the
// jobs keep accepts (removed jobs have no records). limit 0 lists all.
func (m *Manager) Runs(jobID string, keep func(RunRecord) bool, limit int) ([]RunRecord, error) {
	all, err := m.st.runs(jobID)
	if err != nil {
		return nil, err
	}
	out := []RunRecord{}
	for _, r := range all {
		if keep != nil && !keep(r) {
			continue
		}
		out = append(out, r)
		if limit > 0 && len(out) == limit {
			break
		}
	}
	return out, nil
}

// ClearRuns deletes the run records drop matches (all of them when drop is
// nil) and returns how many went. Only history goes: backups, snapshots and
// each job's health stay, and runs still queued or running are not records
// yet, so they are kept.
func (m *Manager) ClearRuns(drop func(RunRecord) bool) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.st.deleteRunsWhere(drop)
}

// Run returns one run record.
func (m *Manager) Run(jobID, key string) (RunRecord, bool) {
	return m.st.run(jobID, key)
}

// Settings returns the administrator's settings.
func (m *Manager) Settings() Settings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings
}

// SetSettings changes the administrator's settings. More workers start
// queued runs at once; fewer let running ones finish.
func (m *Manager) SetSettings(s Settings) error {
	if s.Workers < 1 || s.Workers > 8 {
		return errors.New("between 1 and 8 backups may run at once")
	}
	if s.Limit < 0 {
		return errors.New("the speed limit must not be negative")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.st.putSettings(s); err != nil {
		return err
	}
	m.settings = s
	m.dispatchLocked()
	return nil
}

// notifyRestore reports a finished restore, which the owner started and
// waits for.
func (m *Manager) notifyRestore(j Job, r RunRecord) {
	n := Notice{JobID: j.ID, Level: "info"}
	switch r.Status {
	case "ok":
		n.Title = "Restore finished"
		n.Message = fmt.Sprintf("%s: %d files restored to %s.", j.Name, r.Counts.Copied, r.RestoreTo)
	case "errors":
		n.Level = "warning"
		n.Title = "Restore finished with problems"
		n.Message = fmt.Sprintf("%s: %d files restored to %s, %d could not be.", j.Name, r.Counts.Copied, r.RestoreTo, r.Counts.Failed)
	case "canceled":
		return
	default:
		n.Level = "error"
		n.Title = "Restore failed"
		n.Message = j.Name + ": " + r.Error
	}
	m.host.Notify(j.Owner, n)
}
