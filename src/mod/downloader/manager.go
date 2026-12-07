package downloader

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
	"imuslab.com/arozos/mod/info/logger"
)

// Options configure a Manager.
type Options struct {
	DataDir string //Where the manager keeps its state, e.g. ./system/downloader
	Host    Host
}

// Manager runs the downloads of every user.
type Manager struct {
	dataDir string
	host    Host

	mu        sync.Mutex
	tasks     map[string]*Task
	runs      map[string]*runState
	dirty     map[string]bool
	removed   map[string]bool //task files to delete at the next flush
	settings  settingsFile
	nextOrder int64
	closed    bool

	saveMu sync.Mutex //Serialises writes of task files

	kick chan struct{}
	quit chan struct{}
	loop sync.WaitGroup
	jobs sync.WaitGroup

	limMu    sync.Mutex
	down     *rate.Limiter            //Server wide download limit, shared with the torrent client
	up       *rate.Limiter            //Server wide torrent upload limit
	userLims map[string]*rate.Limiter //Per user web / FTP / SFTP limit

	btMu    sync.Mutex
	bt      *btClient
	btError string //Why the torrent client could not start

	hosts *knownHosts

	//Test hooks
	transportHook func(*http.Transport)
	btHooks       btHooks
	retryDelay    func(attempt int) time.Duration
}

// stopReason tells a finishing job why its context was cancelled.
type stopReason int

const (
	stopNone     stopReason = iota
	stopPause               //The user paused it
	stopRemove              //The user removed it
	stopShutdown            //The server is shutting down: start again next time
	stopRequeue             //Settings changed: start again now
	stopFinish              //The user stopped seeding
)

// runState is the live state of a running task. Engines update it; the
// manager reads it to build views. Lock order: Manager.mu, then runState.mu.
type runState struct {
	cancel      context.CancelFunc
	stop        stopReason //Guarded by Manager.mu
	deleteFiles bool       //Guarded by Manager.mu, with stopRemove
	startDone   int64      //Task.Done when it started

	done     atomic.Int64
	size     atomic.Int64
	uploaded atomic.Int64 //Bytes uploaded in total (torrent)

	mu       sync.Mutex
	phase    string
	conns    int
	peers    int
	seeds    int
	fileDone []int64
	segments func() []Segment

	//Speed, updated every second by the manager
	speed, upSpeed   float64
	lastDone, lastUp int64
	lastAt           time.Time
}

func (rs *runState) setPhase(p string) {
	rs.mu.Lock()
	rs.phase = p
	rs.mu.Unlock()
}

func (rs *runState) setConns(n int) {
	rs.mu.Lock()
	rs.conns = n
	rs.mu.Unlock()
}

// NewManager loads the saved tasks and settings and starts the scheduler.
// Downloads that were running when the server stopped continue.
func NewManager(opts Options) (*Manager, error) {
	if opts.DataDir == "" {
		return nil, errors.New("downloader: DataDir is required")
	}
	if opts.Host == nil {
		return nil, errors.New("downloader: Host is required")
	}
	for _, dir := range []string{"tasks", "staging", "torrent"} {
		if err := os.MkdirAll(filepath.Join(opts.DataDir, dir), 0700); err != nil {
			return nil, err
		}
	}
	m := &Manager{
		dataDir:  opts.DataDir,
		host:     opts.Host,
		tasks:    map[string]*Task{},
		runs:     map[string]*runState{},
		dirty:    map[string]bool{},
		removed:  map[string]bool{},
		kick:     make(chan struct{}, 1),
		quit:     make(chan struct{}),
		userLims: map[string]*rate.Limiter{},
		settings: settingsFile{Server: DefaultServerSettings(), Users: map[string]json.RawMessage{}},
	}
	m.hosts = newKnownHosts(filepath.Join(opts.DataDir, "known_hosts.json"))
	m.loadSettings()
	m.loadTasks()
	m.down = rate.NewLimiter(limitOf(m.settings.Server.MaxDownloadRate), burstOf(m.settings.Server.MaxDownloadRate))
	m.up = rate.NewLimiter(limitOf(m.settings.Server.MaxUploadRate), burstOf(m.settings.Server.MaxUploadRate))

	m.loop.Add(1)
	go m.run()
	m.wake()
	return m, nil
}

// limitOf converts bytes per second (0 = none) into a rate limit.
func limitOf(bytesPerSecond int64) rate.Limit {
	if bytesPerSecond <= 0 {
		return rate.Inf
	}
	return rate.Limit(bytesPerSecond)
}

// burstOf is the burst of a limiter: at least one read buffer.
func burstOf(bytesPerSecond int64) int {
	if bytesPerSecond <= 0 || bytesPerSecond < 256<<10 {
		return 256 << 10
	}
	if bytesPerSecond > 16<<20 {
		return 16 << 20
	}
	return int(bytesPerSecond)
}

func (m *Manager) logf(err error, format string, args ...interface{}) {
	logger.PrintAndLog("Downloader", fmt.Sprintf(format, args...), err)
}

func (m *Manager) wake() {
	select {
	case m.kick <- struct{}{}:
	default:
	}
}

func nowMillis() int64 {
	return time.Now().UnixMilli()
}

func newID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

/*
	Persistence
*/

func (m *Manager) loadSettings() {
	data, err := os.ReadFile(filepath.Join(m.dataDir, "settings.json"))
	if err != nil {
		return
	}
	sf := settingsFile{Server: DefaultServerSettings()}
	if err := json.Unmarshal(data, &sf); err != nil {
		m.logf(err, "Cannot read settings.json, using the defaults")
		return
	}
	sf.Server = sf.Server.clean()
	if sf.Users == nil {
		sf.Users = map[string]json.RawMessage{}
	}
	m.settings = sf
}

// saveSettingsLocked writes settings.json; call with m.mu held.
func (m *Manager) saveSettingsLocked() error {
	data, err := json.MarshalIndent(m.settings, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(m.dataDir, "settings.json"), data)
}

func (m *Manager) loadTasks() {
	entries, err := os.ReadDir(filepath.Join(m.dataDir, "tasks"))
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(m.dataDir, "tasks", e.Name()))
		if err != nil {
			continue
		}
		t := &Task{}
		if err := json.Unmarshal(data, t); err != nil || t.ID == "" || t.ID+".json" != e.Name() {
			m.logf(err, "Skipping unreadable task file %s", e.Name())
			continue
		}
		switch t.State {
		case StateRunning:
			//It was running when the server stopped
			t.State = StateQueued
		case StateQueued, StatePaused, StateSeeding, StateCompleted, StateFailed:
		default:
			t.State = StatePaused
		}
		m.tasks[t.ID] = t
		if t.Order >= m.nextOrder {
			m.nextOrder = t.Order + 1
		}
	}
}

// flush writes the task files that changed. Writes are serialised so an
// older snapshot never overwrites a newer one.
func (m *Manager) flush() {
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.Lock()
	snapshots := make([]Task, 0, len(m.dirty))
	for id := range m.dirty {
		if t := m.tasks[id]; t != nil {
			snapshots = append(snapshots, copyTask(t))
		}
	}
	removed := make([]string, 0, len(m.removed))
	for id := range m.removed {
		removed = append(removed, id)
	}
	m.dirty = map[string]bool{}
	m.removed = map[string]bool{}
	m.mu.Unlock()

	for _, t := range snapshots {
		data, err := json.MarshalIndent(t, "", "  ")
		if err == nil {
			err = writeFileAtomic(m.taskFile(t.ID), data)
		}
		if err != nil {
			m.logf(err, "Cannot save download %s", t.ID)
		}
	}
	for _, id := range removed {
		os.Remove(m.taskFile(id))
	}
}

func (m *Manager) taskFile(id string) string {
	return filepath.Join(m.dataDir, "tasks", id+".json")
}

func (m *Manager) stagingDir(id string) string {
	return filepath.Join(m.dataDir, "staging", id)
}

func (m *Manager) torrentDir(id string) string {
	return filepath.Join(m.dataDir, "torrent", id)
}

// writeFileAtomic writes data to a temporary file and renames it over path.
func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

/*
	Scheduler
*/

func (m *Manager) run() {
	defer m.loop.Done()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.quit:
			return
		case <-m.kick:
			m.schedule()
			m.flush()
		case <-ticker.C:
			m.measure()
			m.schedule()
			m.flush()
		}
	}
}

// schedule starts queued tasks while the user's and the server's limits
// allow, oldest queue position first, and restarts seeding torrents.
func (m *Manager) schedule() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	now := nowMillis()
	active := 0
	perUser := map[string]int{}
	var queued []*Task
	for _, t := range m.tasks {
		switch t.State {
		case StateRunning:
			active++
			perUser[t.Owner]++
		case StateQueued:
			if t.RetryAt <= now {
				queued = append(queued, t)
			}
		case StateSeeding:
			if m.runs[t.ID] == nil {
				m.startLocked(t)
			}
		}
	}
	sort.Slice(queued, func(i, j int) bool {
		if queued[i].Order != queued[j].Order {
			return queued[i].Order < queued[j].Order
		}
		return queued[i].Created < queued[j].Created
	})
	server := m.settings.Server
	for _, t := range queued {
		if server.MaxActive > 0 && active >= server.MaxActive {
			break
		}
		if perUser[t.Owner] >= m.userSettingsLocked(t.Owner).MaxActive {
			continue
		}
		if m.runs[t.ID] != nil {
			//Still winding down from a pause
			continue
		}
		t.State = StateRunning
		t.Started = now
		t.RetryAt = 0
		active++
		perUser[t.Owner]++
		m.startLocked(t)
	}
}

// startLocked starts the engine of a task; call with m.mu held.
func (m *Manager) startLocked(t *Task) {
	ctx, cancel := context.WithCancel(context.Background())
	rs := &runState{cancel: cancel, startDone: t.Done, lastAt: time.Now(), lastDone: t.Done, lastUp: t.Uploaded}
	rs.done.Store(t.Done)
	rs.size.Store(t.Size)
	rs.uploaded.Store(t.Uploaded)
	rs.phase = PhaseConnecting
	m.runs[t.ID] = rs
	m.dirty[t.ID] = true
	j := &job{m: m, id: t.ID, task: copyTask(t), rs: rs}
	m.jobs.Add(1)
	go m.execute(ctx, j)
}

// measure updates the speed of every running task.
func (m *Manager) measure() {
	m.mu.Lock()
	runs := make([]*runState, 0, len(m.runs))
	for _, rs := range m.runs {
		runs = append(runs, rs)
	}
	m.mu.Unlock()
	now := time.Now()
	for _, rs := range runs {
		rs.mu.Lock()
		elapsed := now.Sub(rs.lastAt).Seconds()
		if elapsed > 0.2 {
			done := rs.done.Load()
			up := rs.uploaded.Load()
			instant := float64(done-rs.lastDone) / elapsed
			instantUp := float64(up-rs.lastUp) / elapsed
			if instant < 0 {
				instant = 0
			}
			if instantUp < 0 {
				instantUp = 0
			}
			//Smooth it so the number does not jump around every second
			rs.speed = rs.speed*0.6 + instant*0.4
			rs.upSpeed = rs.upSpeed*0.6 + instantUp*0.4
			if rs.speed < 1 {
				rs.speed = 0
			}
			if rs.upSpeed < 1 {
				rs.upSpeed = 0
			}
			rs.lastDone, rs.lastUp, rs.lastAt = done, up, now
		}
		rs.mu.Unlock()
	}
}

/*
	Running a task
*/

// job is the handle an engine works with.
type job struct {
	m    *Manager
	id   string
	task Task //Copy of the task, kept up to date by update
	rs   *runState

	folder       Folder
	allowPrivate bool
}

// update changes the task (and the engine's copy) under the manager lock.
// fn must only assign fields: it is applied to both copies.
func (j *job) update(fn func(t *Task)) {
	j.m.mu.Lock()
	fn(&j.task)
	if t := j.m.tasks[j.id]; t != nil {
		fn(t)
		j.m.dirty[j.id] = true
	}
	j.m.mu.Unlock()
}

// snapshot returns the engine's copy of the task.
func (j *job) snapshot() Task {
	j.m.mu.Lock()
	defer j.m.mu.Unlock()
	return copyTask(&j.task)
}

func (m *Manager) execute(ctx context.Context, j *job) {
	defer m.jobs.Done()
	err := m.runEngine(ctx, j)
	m.finish(j, err)
}

func (m *Manager) runEngine(ctx context.Context, j *job) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("internal error: %v", r)
			m.logf(err, "Download %s crashed", j.id)
		}
	}()
	t := j.snapshot()
	folder, err := m.host.OpenFolder(t.Owner, t.Folder)
	if err != nil {
		return permanent(err.Error())
	}
	j.folder = folder
	j.allowPrivate = m.host.IsAdmin(t.Owner)
	switch t.Kind {
	case KindHTTP:
		return m.runHTTP(ctx, j)
	case KindFTP:
		return m.runFTP(ctx, j)
	case KindSFTP:
		return m.runSFTP(ctx, j)
	case KindTorrent:
		return m.runTorrent(ctx, j)
	}
	return permanent("Unknown download type " + t.Kind)
}

// finish records how a job ended.
func (m *Manager) finish(j *job, err error) {
	rs := j.rs
	m.mu.Lock()
	delete(m.runs, j.id)
	t := m.tasks[j.id]
	if t == nil {
		//Removed while running
		deleteFiles := rs.deleteFiles
		snapshot := copyTask(&j.task)
		m.mu.Unlock()
		m.cleanup(snapshot, deleteFiles)
		m.wake()
		return
	}
	now := nowMillis()
	t.Done = rs.done.Load()
	if s := rs.size.Load(); s >= 0 || t.Size < 0 {
		t.Size = s
	}
	t.Uploaded = rs.uploaded.Load()
	m.dirty[t.ID] = true
	us := m.userSettingsLocked(t.Owner)
	var notifyTitle, notifyMsg string

	switch rs.stop {
	case stopPause:
		t.State = StatePaused
		t.Error = ""
	case stopShutdown:
		if t.State != StateSeeding {
			t.State = StateQueued
		}
	case stopRequeue:
		if t.State != StateSeeding || t.Kind != KindTorrent {
			t.State = StateQueued
		}
	case stopFinish:
		t.State = StateCompleted
		if t.Finished == 0 {
			t.Finished = now
		}
	default:
		if err == nil {
			t.State = StateCompleted
			t.Error = ""
			t.Attempts = 0
			if t.Finished == 0 {
				t.Finished = now
			}
			//Logins and cookies are not kept once they are no longer needed
			t.Password = ""
			t.Headers = nil
			if !t.Notified {
				t.Notified = true
				notifyTitle, notifyMsg = "Download finished", t.Name+" was saved to "+t.Folder
			}
		} else {
			if t.Done > rs.startDone {
				//It made progress: the retries start over
				t.Attempts = 0
			}
			t.Attempts++
			t.Error = err.Error()
			if !isPermanent(err) && !errors.Is(err, context.Canceled) && t.Attempts <= us.AutoRetry {
				t.State = StateQueued
				t.RetryAt = now + m.backoff(t.Attempts).Milliseconds()
			} else {
				t.State = StateFailed
				t.Finished = now
				notifyTitle, notifyMsg = "Download failed", t.Name+": "+t.Error
			}
		}
	}
	owner := t.Owner
	m.mu.Unlock()
	if notifyTitle != "" && us.Notify {
		m.host.Notify(owner, notifyTitle, notifyMsg)
	}
	m.wake()
}

func (m *Manager) backoff(attempt int) time.Duration {
	if m.retryDelay != nil {
		return m.retryDelay(attempt)
	}
	d := time.Duration(5<<uint(attempt-1)) * time.Second
	if d > 5*time.Minute || d <= 0 {
		d = 5 * time.Minute
	}
	return d
}

// notifyDone tells the user a download finished; used by torrents when they
// start seeding, which can last much longer.
func (j *job) notifyDone() {
	m := j.m
	m.mu.Lock()
	t := m.tasks[j.id]
	if t == nil || t.Notified {
		m.mu.Unlock()
		return
	}
	t.Notified = true
	j.task.Notified = true
	m.dirty[t.ID] = true
	owner, name, folder := t.Owner, t.Name, t.Folder
	notify := m.userSettingsLocked(owner).Notify
	m.mu.Unlock()
	if notify {
		m.host.Notify(owner, "Download finished", name+" was saved to "+folder)
	}
}

// cleanup deletes what a removed task leaves behind: always its partial
// data, and its finished files when deleteFiles is set.
func (m *Manager) cleanup(t Task, deleteFiles bool) {
	os.RemoveAll(m.stagingDir(t.ID))
	if t.Kind == KindTorrent {
		os.RemoveAll(m.torrentDir(t.ID))
	}
	if t.Name == "" || t.Staged && !deleteFiles {
		return
	}
	folder, err := m.host.OpenFolder(t.Owner, t.Folder)
	if err != nil {
		return
	}
	if t.Kind == KindTorrent {
		finished := t.finished()
		if deleteFiles || !finished && t.Done == 0 {
			if folder.Exists(t.Name) {
				folder.Remove(t.Name)
			}
			if folder.Exists(t.Name + ".part") {
				folder.Remove(t.Name + ".part")
			}
			return
		}
		if local := folder.LocalPath(); local != "" && !t.Staged {
			removePartFiles(filepath.Join(local, filepath.FromSlash(t.Name)))
		}
		return
	}
	if !t.Staged && t.State != StateCompleted && folder.LocalPath() != "" {
		os.Remove(filepath.Join(folder.LocalPath(), filepath.FromSlash(t.Name)+".part"))
	}
	if deleteFiles && t.State == StateCompleted && folder.Exists(t.Name) {
		folder.Remove(t.Name)
	}
}

// removePartFiles deletes the unfinished ".part" files of a torrent and the
// folders left empty.
func removePartFiles(root string) {
	if info, err := os.Stat(root + ".part"); err == nil && !info.IsDir() {
		os.Remove(root + ".part")
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return
	}
	var dirs []string
	filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if fi.IsDir() {
			dirs = append(dirs, p)
		} else if strings.HasSuffix(fi.Name(), ".part") {
			os.Remove(p)
		}
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		os.Remove(dirs[i]) //Only succeeds when empty
	}
}

/*
	Names
*/

// reserveName picks a free name for a task in its folder: name itself, or
// "name (n).ext" when a file or another download already uses it. With the
// overwrite policy an existing file may be replaced, but never the file of
// another download.
func (m *Manager) reserveName(id string, owner string, folderPath string, folder Folder, want string, conflict string) string {
	m.mu.Lock()
	taken := map[string]bool{}
	for _, t := range m.tasks {
		if t.ID == id || t.Owner != owner || t.Name == "" || t.State == StateCompleted || t.State == StateFailed {
			continue
		}
		if strings.EqualFold(strings.TrimSuffix(t.Folder, "/"), strings.TrimSuffix(folderPath, "/")) {
			taken[strings.ToLower(t.Name)] = true
		}
	}
	m.mu.Unlock()
	free := func(name string) bool {
		if taken[strings.ToLower(name)] {
			return false
		}
		if folder == nil {
			return true
		}
		if conflict == ConflictOverwrite {
			return !folder.Exists(name + ".part")
		}
		return !folder.Exists(name) && !folder.Exists(name+".part")
	}
	if free(want) {
		return want
	}
	for n := 1; n < 10000; n++ {
		candidate := numberedName(want, n)
		if free(candidate) {
			return candidate
		}
	}
	return numberedName(want, int(time.Now().Unix()))
}

/*
	Settings and limits
*/

// userSettingsLocked returns a user's settings; call with m.mu held.
func (m *Manager) userSettingsLocked(owner string) UserSettings {
	return decodeUserSettings(m.settings.Users[owner])
}

// UserSettings returns the settings of a user.
func (m *Manager) UserSettings(owner string) UserSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.userSettingsLocked(owner)
}

// SetUserSettings saves the settings of a user and returns them cleaned.
func (m *Manager) SetUserSettings(owner string, s UserSettings) (UserSettings, error) {
	s = s.clean()
	data, err := json.Marshal(s)
	if err != nil {
		return s, err
	}
	m.mu.Lock()
	m.settings.Users[owner] = data
	err = m.saveSettingsLocked()
	m.mu.Unlock()
	m.limMu.Lock()
	if lim := m.userLims[owner]; lim != nil {
		lim.SetLimit(limitOf(s.SpeedLimit))
		lim.SetBurst(burstOf(s.SpeedLimit))
	}
	m.limMu.Unlock()
	m.wake()
	return s, err
}

// ServerSettings returns the administrator's limits.
func (m *Manager) ServerSettings() ServerSettings {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.settings.Server
}

// SetServerSettings saves the administrator's limits. Changing the torrent
// port or turning torrents off restarts or stops the running torrents.
func (m *Manager) SetServerSettings(s ServerSettings) (ServerSettings, error) {
	s = s.clean()
	m.mu.Lock()
	old := m.settings.Server
	m.settings.Server = s
	err := m.saveSettingsLocked()
	restartTorrents := old.TorrentEnabled != s.TorrentEnabled || old.TorrentPort != s.TorrentPort ||
		old.TorrentUPnP != s.TorrentUPnP || old.TorrentLAN != s.TorrentLAN
	var stopping []*runState
	if restartTorrents {
		for id, rs := range m.runs {
			if t := m.tasks[id]; t != nil && t.Kind == KindTorrent {
				rs.stop = stopRequeue
				if !s.TorrentEnabled {
					rs.stop = stopPause
				}
				stopping = append(stopping, rs)
			}
		}
	}
	m.mu.Unlock()

	m.down.SetLimit(limitOf(s.MaxDownloadRate))
	m.down.SetBurst(burstOf(s.MaxDownloadRate))
	m.up.SetLimit(limitOf(s.MaxUploadRate))
	m.up.SetBurst(burstOf(s.MaxUploadRate))

	if restartTorrents {
		for _, rs := range stopping {
			rs.cancel()
		}
		//The client is closed once its torrents are dropped, and started
		//again with the new settings by the next torrent
		go func() {
			deadline := time.Now().Add(15 * time.Second)
			for time.Now().Before(deadline) {
				m.mu.Lock()
				busy := false
				for id := range m.runs {
					if t := m.tasks[id]; t != nil && t.Kind == KindTorrent {
						busy = true
					}
				}
				m.mu.Unlock()
				if !busy {
					break
				}
				time.Sleep(100 * time.Millisecond)
			}
			m.closeTorrentClient()
			m.wake()
		}()
	}
	m.wake()
	return s, err
}

// limiters returns the rate limiters a web / FTP / SFTP download of owner
// waits on: the user's own and the server's.
func (m *Manager) limiters(owner string) []*rate.Limiter {
	us := m.UserSettings(owner)
	m.limMu.Lock()
	lim := m.userLims[owner]
	if lim == nil {
		lim = rate.NewLimiter(limitOf(us.SpeedLimit), burstOf(us.SpeedLimit))
		m.userLims[owner] = lim
	}
	m.limMu.Unlock()
	return []*rate.Limiter{lim, m.down}
}

// waitLimit blocks until n bytes may be read.
func waitLimit(ctx context.Context, lims []*rate.Limiter, n int) error {
	for n > 0 {
		chunk := n
		if chunk > 128<<10 {
			chunk = 128 << 10
		}
		for _, l := range lims {
			if l == nil || l.Limit() == rate.Inf {
				continue
			}
			if chunk > l.Burst() {
				chunk = l.Burst()
			}
			if err := l.WaitN(ctx, chunk); err != nil {
				return err
			}
		}
		n -= chunk
	}
	return nil
}

/*
	Public API
*/

// AddRequest describes a new download.
type AddRequest struct {
	URL         string            `json:"url"`         //http(s), ftp(s), sftp or magnet link
	Torrent     []byte            `json:"-"`           //Contents of a .torrent file, instead of URL
	Folder      string            `json:"folder"`      //Destination folder, the user's default when empty
	Name        string            `json:"name"`        //File name, picked from the server when empty
	Connections int               `json:"connections"` //0 = the user's setting
	Headers     map[string]string `json:"headers"`     //Extra request headers (http)
	Username    string            `json:"username"`
	Password    string            `json:"password"`
	Checksum    string            `json:"checksum"` //"sha256:<hex>", "sha1:", "md5:" or a bare hex digest
	Conflict    string            `json:"conflict"` //"rename" or "overwrite", the user's setting when empty
	Paused      bool              `json:"paused"`   //Add it without starting
	Files       []int             `json:"files"`    //Torrent files to download, all when empty
}

// Add creates a download for owner.
func (m *Manager) Add(owner string, req AddRequest) (TaskView, error) {
	m.mu.Lock()
	closed := m.closed
	us := m.userSettingsLocked(owner)
	server := m.settings.Server
	m.mu.Unlock()
	if closed {
		return TaskView{}, ErrClosed
	}

	t := &Task{
		ID:          newID(),
		Owner:       owner,
		Folder:      strings.TrimSpace(req.Folder),
		Created:     nowMillis(),
		Size:        -1,
		Connections: req.Connections,
		Conflict:    req.Conflict,
		Username:    req.Username,
		Password:    req.Password,
		State:       StateQueued,
	}
	if t.Folder == "" {
		t.Folder = us.Folder
	}
	if !strings.HasSuffix(t.Folder, "/") {
		t.Folder += "/"
	}
	if t.Connections <= 0 {
		t.Connections = us.Connections
	}
	if t.Connections > server.MaxConnections {
		t.Connections = server.MaxConnections
	}
	if t.Conflict != ConflictOverwrite && t.Conflict != ConflictRename {
		t.Conflict = us.Conflict
	}
	if req.Paused {
		t.State = StatePaused
	}
	checksum, err := parseChecksum(req.Checksum)
	if err != nil {
		return TaskView{}, err
	}
	t.Checksum = checksum
	headers, err := cleanHeaders(req.Headers)
	if err != nil {
		return TaskView{}, err
	}
	t.Headers = headers

	folder, err := m.host.OpenFolder(owner, t.Folder)
	if err != nil {
		return TaskView{}, err
	}

	rawURL := strings.TrimSpace(req.URL)
	var torrentData []byte
	switch {
	case len(req.Torrent) > 0:
		t.Kind = KindTorrent
		torrentData = req.Torrent
	case rawURL == "":
		return TaskView{}, errors.New("Enter a link to download")
	default:
		kind, err := kindOf(rawURL)
		if err != nil {
			return TaskView{}, err
		}
		t.Kind = kind
		t.URL = rawURL
		if kind == KindHTTP && looksLikeTorrentURL(rawURL) {
			//A link to a .torrent file downloads what the torrent describes
			data, err := m.fetchTorrentFile(context.Background(), owner, rawURL, headers)
			if err == nil {
				t.Kind = KindTorrent
				torrentData = data
			}
		}
	}

	if t.Kind == KindTorrent {
		if !server.TorrentEnabled {
			return TaskView{}, ErrTorrentDisabled
		}
		t.Checksum = ""
		t.Headers = nil
		if err := m.prepareTorrent(t, torrentData, req.Files); err != nil {
			return TaskView{}, err
		}
	} else {
		name := sanitizeName(strings.TrimSpace(req.Name))
		if strings.TrimSpace(req.Name) != "" {
			t.NameFixed = true
		} else {
			name = sanitizeName(nameFromURL(rawURL))
		}
		t.Name = m.reserveName(t.ID, owner, t.Folder, folder, name, t.Conflict)
	}
	if t.Kind == KindTorrent && t.Name != "" && len(t.Files) > 0 {
		//The torrent's info is known: its folder (or file) name is decided now
		t.Name = m.reserveName(t.ID, owner, t.Folder, folder, t.Name, ConflictRename)
		t.NameFixed = true
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		os.RemoveAll(m.torrentDir(t.ID))
		return TaskView{}, ErrClosed
	}
	if t.InfoHash != "" {
		for _, other := range m.tasks {
			if other.InfoHash == t.InfoHash && other.State != StateCompleted && other.State != StateFailed {
				m.mu.Unlock()
				os.RemoveAll(m.torrentDir(t.ID))
				if other.Owner == owner {
					return TaskView{}, errors.New("This torrent is already in your download list")
				}
				return TaskView{}, errors.New("This torrent is already being downloaded on this server")
			}
		}
	}
	t.Order = m.nextOrder
	m.nextOrder++
	m.tasks[t.ID] = t
	m.dirty[t.ID] = true
	view := m.viewLocked(t)
	m.mu.Unlock()
	m.wake()
	return view, nil
}

// List returns the downloads of owner in queue order.
func (m *Manager) List(owner string) []TaskView {
	m.mu.Lock()
	defer m.mu.Unlock()
	views := []TaskView{}
	for _, t := range m.tasks {
		if t.Owner == owner {
			views = append(views, m.viewLocked(t))
		}
	}
	sort.Slice(views, func(i, j int) bool {
		if views[i].Order != views[j].Order {
			return views[i].Order < views[j].Order
		}
		return views[i].Created < views[j].Created
	})
	return views
}

// Get returns one download of owner.
func (m *Manager) Get(owner string, id string) (TaskView, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.tasks[id]
	if t == nil || t.Owner != owner {
		return TaskView{}, ErrNotFound
	}
	return m.viewLocked(t), nil
}

// Stats sums up the downloads of owner.
type Stats struct {
	Down    int64 `json:"down"` //Bytes per second
	Up      int64 `json:"up"`
	Active  int   `json:"active"` //Running and seeding
	Queued  int   `json:"queued"`
	Total   int   `json:"total"`
	Torrent bool  `json:"torrent"` //Torrents can be added
}

// Stats returns the totals of owner's downloads.
func (m *Manager) Stats(owner string) Stats {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := Stats{Torrent: m.settings.Server.TorrentEnabled}
	for _, t := range m.tasks {
		if t.Owner != owner {
			continue
		}
		s.Total++
		switch t.State {
		case StateRunning, StateSeeding:
			s.Active++
		case StateQueued:
			s.Queued++
		}
		if rs := m.runs[t.ID]; rs != nil {
			rs.mu.Lock()
			s.Down += int64(rs.speed)
			s.Up += int64(rs.upSpeed)
			rs.mu.Unlock()
		}
	}
	return s
}

// ServerStats are the totals of every user, for administrators.
type ServerStats struct {
	Running     int    `json:"running"`
	Queued      int    `json:"queued"`
	Seeding     int    `json:"seeding"`
	Users       int    `json:"users"` //Users with something running
	Down        int64  `json:"down"`
	Up          int64  `json:"up"`
	TorrentPort int    `json:"torrentPort"`  //Port the torrent client listens on, 0 when it is not running
	TorrentNote string `json:"torrentError"` //Why the torrent client could not start
}

// ServerStats returns the totals of every user.
func (m *Manager) ServerStats() ServerStats {
	m.mu.Lock()
	s := ServerStats{}
	users := map[string]bool{}
	for _, t := range m.tasks {
		switch t.State {
		case StateRunning:
			s.Running++
			users[t.Owner] = true
		case StateQueued:
			s.Queued++
		case StateSeeding:
			s.Seeding++
		}
		if rs := m.runs[t.ID]; rs != nil {
			rs.mu.Lock()
			s.Down += int64(rs.speed)
			s.Up += int64(rs.upSpeed)
			rs.mu.Unlock()
		}
	}
	s.Users = len(users)
	m.mu.Unlock()
	m.btMu.Lock()
	if m.bt != nil {
		s.TorrentPort = m.bt.port
	}
	s.TorrentNote = m.btError
	m.btMu.Unlock()
	return s
}

// ownedLocked returns a task of owner; call with m.mu held.
func (m *Manager) ownedLocked(owner, id string) (*Task, error) {
	t := m.tasks[id]
	if t == nil || t.Owner != owner {
		return nil, ErrNotFound
	}
	return t, nil
}

// Pause stops a download; Resume continues it later.
func (m *Manager) Pause(owner, id string) error {
	m.mu.Lock()
	t, err := m.ownedLocked(owner, id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	rs := m.runs[id]
	switch {
	case rs != nil && (t.State == StateRunning || t.State == StateSeeding):
		rs.stop = stopPause
		m.mu.Unlock()
		rs.cancel()
		return nil
	case t.State == StateQueued:
		t.State = StatePaused
		t.RetryAt = 0
		m.dirty[id] = true
	}
	m.mu.Unlock()
	m.wake()
	return nil
}

// Resume queues a paused or failed download again.
func (m *Manager) Resume(owner, id string) error {
	m.mu.Lock()
	t, err := m.ownedLocked(owner, id)
	if err == nil && (t.State == StatePaused || t.State == StateFailed || t.State == StateQueued) {
		t.State = StateQueued
		t.RetryAt = 0
		t.Attempts = 0
		t.Error = ""
		t.Finished = 0
		m.dirty[id] = true
	}
	m.mu.Unlock()
	m.wake()
	return err
}

// PauseAll pauses every running or queued download of owner.
func (m *Manager) PauseAll(owner string) {
	m.mu.Lock()
	var ids []string
	for id, t := range m.tasks {
		if t.Owner == owner && (t.State == StateRunning || t.State == StateQueued) {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Pause(owner, id)
	}
}

// ResumeAll queues every paused download of owner.
func (m *Manager) ResumeAll(owner string) {
	m.mu.Lock()
	var ids []string
	for id, t := range m.tasks {
		if t.Owner == owner && t.State == StatePaused {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Resume(owner, id)
	}
}

// Remove deletes a download from the list. Partial data is always deleted;
// finished files only with deleteFiles.
func (m *Manager) Remove(owner, id string, deleteFiles bool) error {
	m.mu.Lock()
	t, err := m.ownedLocked(owner, id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	delete(m.tasks, id)
	delete(m.dirty, id)
	m.removed[id] = true
	rs := m.runs[id]
	snapshot := copyTask(t)
	if rs != nil {
		rs.stop = stopRemove
		rs.deleteFiles = deleteFiles
	}
	m.mu.Unlock()
	if rs != nil {
		//finish() cleans up once the engine has let go of the files
		rs.cancel()
	} else {
		go m.cleanup(snapshot, deleteFiles)
	}
	m.wake()
	return nil
}

// Clear removes the finished downloads of owner from the list, keeping their
// files. which is "completed", "failed" or "finished" (both).
func (m *Manager) Clear(owner string, which string) int {
	m.mu.Lock()
	var ids []string
	for id, t := range m.tasks {
		if t.Owner != owner {
			continue
		}
		if (which == "completed" || which == "finished") && t.State == StateCompleted ||
			(which == "failed" || which == "finished") && t.State == StateFailed {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.Remove(owner, id, false)
	}
	return len(ids)
}

// Move changes the queue position of a download: "top" or "bottom".
func (m *Manager) Move(owner, id, where string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.ownedLocked(owner, id)
	if err != nil {
		return err
	}
	min, max := t.Order, t.Order
	for _, o := range m.tasks {
		if o.Order < min {
			min = o.Order
		}
		if o.Order > max {
			max = o.Order
		}
	}
	switch where {
	case "top":
		t.Order = min - 1
	case "bottom":
		t.Order = max + 1
		if t.Order >= m.nextOrder {
			m.nextOrder = t.Order + 1
		}
	default:
		return errors.New("unknown position " + where)
	}
	m.dirty[id] = true
	return nil
}

// StopSeeding ends the seeding of a finished torrent.
func (m *Manager) StopSeeding(owner, id string) error {
	m.mu.Lock()
	t, err := m.ownedLocked(owner, id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	if t.State != StateSeeding {
		m.mu.Unlock()
		return nil
	}
	if rs := m.runs[id]; rs != nil {
		rs.stop = stopFinish
		m.mu.Unlock()
		rs.cancel()
		return nil
	}
	t.State = StateCompleted
	m.dirty[id] = true
	m.mu.Unlock()
	m.wake()
	return nil
}

// SetFiles picks the files of a torrent to download. A running torrent
// restarts with the new choice; a finished one downloads the files it is
// missing.
func (m *Manager) SetFiles(owner, id string, files []int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.ownedLocked(owner, id)
	if err != nil {
		return err
	}
	if t.Kind != KindTorrent {
		return errors.New("Only torrents have files to choose")
	}
	if len(t.Files) == 0 {
		return errors.New("The list of files is not known yet")
	}
	selected, err := cleanSelection(files, len(t.Files))
	if err != nil {
		return err
	}
	selected = normalizeSelection(selected, t.Files)
	if selected != nil && len(selected) == 0 {
		return errors.New("Choose at least one file")
	}
	t.Selected = selected
	t.Size = t.selectedSize()
	m.dirty[id] = true
	if rs := m.runs[id]; rs != nil {
		rs.stop = stopRequeue
		rs.cancel()
		if t.State == StateSeeding {
			t.State = StateRunning
		}
		return nil
	}
	if t.State == StateCompleted || t.State == StateSeeding {
		t.State = StateQueued
		t.Finished = 0
		t.Adopted = false
		m.wake()
	}
	return nil
}

// cleanSelection checks torrent file indexes and sorts them.
func cleanSelection(files []int, count int) ([]int, error) {
	seen := map[int]bool{}
	out := []int{}
	for _, f := range files {
		if f < 0 || f >= count {
			return nil, fmt.Errorf("There is no file number %d in this torrent", f)
		}
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("Choose at least one file")
	}
	sort.Ints(out)
	return out, nil
}

// Close stops every download so it continues at the next start, and saves
// the state.
func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	for _, rs := range m.runs {
		rs.stop = stopShutdown
		rs.cancel()
	}
	m.mu.Unlock()

	done := make(chan struct{})
	go func() {
		m.jobs.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		m.logf(nil, "Some downloads did not stop in time")
	}
	close(m.quit)
	m.loop.Wait()
	m.flush()
	m.closeTorrentClient()
}

// viewLocked builds the view of a task; call with m.mu held.
func (m *Manager) viewLocked(t *Task) TaskView {
	v := TaskView{
		ID:          t.ID,
		Kind:        t.Kind,
		URL:         displayURL(t.URL),
		Name:        t.Name,
		Folder:      t.Folder,
		Path:        joinName(t.Folder, t.Name),
		State:       t.State,
		Error:       t.Error,
		Size:        t.Size,
		Done:        t.Done,
		ETA:         -1,
		Resumable:   t.Resumable,
		Created:     t.Created,
		Started:     t.Started,
		Finished:    t.Finished,
		Order:       t.Order,
		Checksum:    t.Checksum,
		ChecksumOK:  t.ChecksumOK,
		Segments:    t.Segments,
		Attempts:    t.Attempts,
		RetryAt:     t.RetryAt,
		HasLogin:    t.Username != "" || t.Password != "",
		Connections: 0,
	}
	if t.Name == "" {
		v.Path = t.Folder
	}
	for k := range t.Headers {
		v.Headers = append(v.Headers, k)
	}
	sort.Strings(v.Headers)
	uploaded := t.Uploaded
	var fileDone []int64
	if rs := m.runs[t.ID]; rs != nil {
		v.Done = rs.done.Load()
		v.Size = rs.size.Load()
		uploaded = rs.uploaded.Load()
		rs.mu.Lock()
		v.Phase = rs.phase
		v.Connections = rs.conns
		v.Speed = int64(rs.speed)
		v.UpSpeed = int64(rs.upSpeed)
		if rs.segments != nil {
			v.Segments = rs.segments()
		}
		fileDone = append(fileDone, rs.fileDone...)
		peers := rs.peers
		rs.mu.Unlock()
		if t.Kind == KindTorrent {
			v.Connections = peers
		}
		if v.Speed > 0 && v.Size > 0 && v.Size >= v.Done {
			v.ETA = (v.Size - v.Done) / v.Speed
		}
	}
	if v.Size > 0 {
		v.Progress = float64(v.Done) * 100 / float64(v.Size)
		if v.Progress > 100 {
			v.Progress = 100
		}
	} else if v.Size == 0 && t.State == StateCompleted {
		v.Progress = 100
	} else {
		v.Progress = -1
	}
	if t.State == StateCompleted {
		v.Progress = 100
	}
	if len(v.Segments) > 0 {
		v.Segments = compactSegments(v.Segments, 128)
	}
	if t.Kind == KindTorrent {
		us := m.userSettingsLocked(t.Owner)
		tv := &TorrentView{
			InfoHash: t.InfoHash,
			Uploaded: uploaded,
			Files:    []TorrentFileView{},
		}
		if us.Seeds() {
			tv.SeedRatio = us.SeedRatio
		}
		if rs := m.runs[t.ID]; rs != nil {
			rs.mu.Lock()
			tv.Peers, tv.Seeds = rs.peers, rs.seeds
			rs.mu.Unlock()
		}
		if size := t.selectedSize(); size > 0 {
			tv.Ratio = float64(uploaded) / float64(size)
		}
		if t.SeedStart > 0 && us.SeedHours > 0 {
			tv.SeedUntil = t.SeedStart + int64(us.SeedHours*3600*1000)
		}
		for i, f := range t.Files {
			if f.Path == "" {
				//Padding file
				continue
			}
			fv := TorrentFileView{Index: i, Path: f.Path, Size: f.Size, Selected: t.fileSelected(i)}
			if i < len(fileDone) {
				fv.Done = fileDone[i]
			} else if t.finished() && fv.Selected {
				fv.Done = f.Size
			}
			tv.Files = append(tv.Files, fv)
		}
		v.Torrent = tv
		v.Segments = nil
	}
	return v
}

// compactSegments merges neighbouring finished ranges so a view never
// carries more than max segments.
func compactSegments(segs []Segment, max int) []Segment {
	out := make([]Segment, 0, len(segs))
	sorted := append([]Segment(nil), segs...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Start < sorted[j].Start })
	for _, s := range sorted {
		n := len(out)
		complete := s.Done >= s.End-s.Start+1
		if n > 0 {
			prev := &out[n-1]
			prevComplete := prev.Done >= prev.End-prev.Start+1
			if prevComplete && complete && prev.End+1 == s.Start {
				prev.End = s.End
				prev.Done = prev.End - prev.Start + 1
				continue
			}
		}
		out = append(out, s)
	}
	for len(out) > max {
		//Merge the smallest neighbouring pair
		best := 0
		bestSize := int64(-1)
		for i := 0; i+1 < len(out); i++ {
			size := out[i+1].End - out[i].Start
			if bestSize < 0 || size < bestSize {
				best, bestSize = i, size
			}
		}
		a, b := out[best], out[best+1]
		merged := Segment{Start: a.Start, End: b.End, Done: a.Done + b.Done}
		out = append(out[:best], append([]Segment{merged}, out[best+2:]...)...)
	}
	return out
}
