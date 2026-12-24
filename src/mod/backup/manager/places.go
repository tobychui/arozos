package manager

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

// FolderHost is implemented by hosts with drives that keep a folder per
// user, where one path is another folder for each of them.
type FolderHost interface {
	// PerUser reports whether the drive of a virtual path is such a drive.
	PerUser(vpath string) bool
}

// realFolder is where a local folder really is, through links. The end of
// the path may not exist yet.
func realFolder(p string) string {
	p = filepath.Clean(p)
	dir, rest := p, ""
	for {
		if real, err := finalPath(dir); err == nil {
			return filepath.Join(real, rest)
		}
		up := filepath.Dir(dir)
		if up == dir {
			return p
		}
		dir, rest = up, filepath.Join(filepath.Base(dir), rest)
	}
}

// folderKey is the form two local folders are compared in: without case,
// since many disks ignore it.
func folderKey(p string) string {
	return strings.ToLower(strings.TrimSuffix(strings.ReplaceAll(p, "\\", "/"), "/")) + "/"
}

// realWithin reports whether the local folder a is b or inside it, also when
// one of them is reached through a link.
func realWithin(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return strings.HasPrefix(folderKey(a), folderKey(b)) || strings.HasPrefix(folderKey(realFolder(a)), folderKey(realFolder(b)))
}

// realOverlap is overlaps for two local folders on this machine.
func realOverlap(a, b string) bool {
	return realWithin(a, b) || realWithin(b, a)
}

// within reports whether the virtual path a is b or inside it. Drive ids and
// names compare without case, since many drives ignore it.
func within(a, b string) bool {
	return strings.HasPrefix(folderKey(cleanVPath(a)), folderKey(cleanVPath(b)))
}

// overlaps reports whether one virtual path is inside the other (or the
// same).
func overlaps(a, b string) bool {
	return within(a, b) || within(b, a)
}

// checkVPath refuses paths that are not one plain folder of a drive.
func checkVPath(p string) error {
	drive, rest, ok := strings.Cut(p, ":/")
	if !ok || drive == "" || len(p) > maxPathLength || strings.ContainsRune(p, 0) {
		return fmt.Errorf("%q is not a path on a drive", p)
	}
	for _, e := range strings.Split(strings.ReplaceAll(rest, "\\", "/"), "/") {
		if e == ".." {
			return fmt.Errorf("%q is not a path on a drive", p)
		}
	}
	if strings.TrimSpace(p) != p {
		return fmt.Errorf("%q starts or ends with a space, so ArozOS cannot open it; rename the folder first", p)
	}
	return nil
}

// place is a folder that holds a backup, or a copy of one.
type place struct {
	at     string // where it really is: placeOfLocked
	target string
	owner  string
	name   string // of the backup
}

// taken is the error for a folder that another backup uses. The names of
// other users' backups are theirs to know.
func (p place) taken(owner, folder string) error {
	if p.owner != owner {
		return fmt.Errorf("%s is already used by a backup of another user", folder)
	}
	return fmt.Errorf("%s is already used by the backup %q", folder, p.name)
}

// placesLocked lists every backup folder in use, of jobs and their copies,
// except the job skipJob's own; with skipCopy set, only that copy of the
// job is left out.
func (m *Manager) placesLocked(skipJob, skipCopy string) []place {
	var out []place
	for _, j := range m.jobs {
		if j.ID != skipJob || skipCopy != "" {
			out = append(out, place{m.placeOfLocked(j.Owner, j.Target), j.Target, j.Owner, j.Name})
		}
		for _, c := range j.Copies {
			if j.ID == skipJob && c.ID == skipCopy {
				continue
			}
			out = append(out, place{m.placeOfLocked(j.Owner, c.Target), c.Target, j.Owner, j.Name})
		}
	}
	return out
}

// placeOfLocked is where a target really is, for the checks that two jobs
// do not share a folder: on a shared remote and on drives with a folder per
// user, users' folders differ.
func (m *Manager) placeOfLocked(owner, target string) string {
	if !IsRemoteTarget(target) {
		if h, ok := m.host.(FolderHost); ok && h.PerUser(target) {
			if drive, rest, ok := strings.Cut(cleanVPath(target), ":/"); ok {
				return drive + ":" + owner + ":/" + rest
			}
		}
		return target
	}
	r, folder, err := m.remoteForLocked(owner, target)
	if err != nil {
		return target
	}
	return RemotePrefix + r.ID + "/" + folder
}

// localFolder is the folder on this machine behind a virtual path of a
// user, or "".
func (m *Manager) localFolder(owner, vpath string) string {
	if IsRemoteTarget(vpath) || vpath == SystemSource {
		return ""
	}
	loc, err := m.host.Resolve(owner, vpath)
	if err != nil {
		return ""
	}
	return loc.Folder.Local
}

// findPlace looks for a backup folder that clashes with a folder of owner,
// also when the two are reached by different drives or links. inside only
// counts backup folders that hold the folder, not those in it.
func (m *Manager) findPlace(owner, target, skipJob, skipCopy string, inside bool) (place, bool) {
	m.mu.Lock()
	at := m.placeOfLocked(owner, target)
	places := m.placesLocked(skipJob, skipCopy)
	m.mu.Unlock()
	for _, p := range places {
		if within(at, p.at) || (!inside && within(p.at, at)) {
			return p, true
		}
	}
	local := m.localFolder(owner, target)
	if local == "" {
		return place{}, false
	}
	for _, p := range places {
		other := m.localFolder(p.owner, p.target)
		if realWithin(local, other) || (!inside && realWithin(other, local)) {
			return p, true
		}
	}
	return place{}, false
}

var errRestoreIntoBackup = errors.New("files cannot be restored into the backup folder")

// checkRestoreTo refuses to restore into a folder that holds a backup.
func (m *Manager) checkRestoreTo(user, to string, j Job) error {
	if err := checkVPath(to); err != nil {
		return err
	}
	m.mu.Lock()
	own := overlaps(m.placeOfLocked(user, to), m.placeOfLocked(j.Owner, j.Target))
	m.mu.Unlock()
	if own || realOverlap(m.localFolder(user, to), m.localFolder(j.Owner, j.Target)) {
		return errRestoreIntoBackup
	}
	if _, found := m.findPlace(user, to, "", "", true); found {
		return errRestoreIntoBackup
	}
	return nil
}

// --- the clock -----------------------------------------------------------------

// clockChecks in a row must find a stored time in the future before it is
// put right. A small computer without a clock of its own starts years in
// the past until it has asked the network for the time.
const clockChecks = 10

// since is how long ago t was, 0 for a time in the future.
func since(now, t time.Time) time.Duration {
	if t.After(now) {
		return 0
	}
	return now.Sub(t)
}

// notAhead sets the times that are in the future to now and reports whether
// there were any.
func notAhead(now time.Time, times ...*time.Time) bool {
	found := false
	for _, t := range times {
		if t.After(now) {
			*t, found = now, true
		}
	}
	return found
}

// fixClock keeps a clock that was ahead for a while, and is right again,
// from holding up everything until the time it once showed: schedules,
// checks and the age of backups start again from now.
func (m *Manager) fixClock() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	now := m.now()
	jobs, sets := map[string]JobState{}, map[string]ParityState{}
	for id := range m.jobs {
		st := m.st.state(id)
		found := notAhead(now, &st.LastScheduled, &st.LastSuccess, &st.LastPrune, &st.LastScrub, &st.ScrubRound, &st.LastDrill)
		for cid, cs := range st.Copies {
			if notAhead(now, &cs.LastScheduled, &cs.LastSuccess) {
				st.Copies[cid], found = cs, true
			}
		}
		if found {
			jobs[id] = st
		}
	}
	for id := range m.sets {
		st := m.st.parityState(id)
		if notAhead(now, &st.LastScheduled, &st.LastSuccess, &st.LastScrub, &st.ScrubRound) {
			sets[id] = st
		}
	}
	if len(jobs)+len(sets) == 0 {
		m.aheadSeen = 0
		return
	}
	if m.aheadSeen++; m.aheadSeen < clockChecks {
		return
	}
	m.aheadSeen = 0
	m.log.Warn("the clock of this server was ahead; schedules start again from now", "jobs", len(jobs), "paritySets", len(sets))
	for id, st := range jobs {
		if err := m.st.putState(id, st); err != nil {
			m.log.Warn("could not save a job's schedule state", "job", id, "error", err)
		}
	}
	for id, st := range sets {
		m.saveParityStateLocked(id, st)
	}
}
