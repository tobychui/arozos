package manager

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/recovery"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/scan"
)

// Kinds of job.
const (
	KindMirror    = "mirror"    // the target becomes an exact copy of the source
	KindSync      = "sync"      // a one-way copy with deletion and overwrite policies
	KindVersioned = "versioned" // snapshots in a repository (mod/backup/repo)
)

// Notification levels of a job.
const (
	NotifyFailures = "failures" // runs that failed or were stopped (default)
	NotifyWarnings = "warnings" // and runs where some files failed
	NotifyAlways   = "always"   // every run
	NotifyNever    = "never"
)

// Limits of a job's fields.
const (
	maxNameLength = 80
	maxPathLength = 1024
)

// Job is a backup the user set up: what to copy, where to, how and when.
type Job struct {
	ID       string   `json:"id"`
	Owner    string   `json:"owner"`
	Name     string   `json:"name"`
	Kind     string   `json:"kind"`
	Source   string   `json:"source"` // virtual path of the folder to back up
	Target   string   `json:"target"` // virtual path of the folder to back up into
	Schedule Schedule `json:"schedule"`
	// Settings are stored on the target too (mirror.Settings), so the
	// arozbackup command repeats the job exactly. Mode follows Kind. A
	// versioned job leaves them empty and uses Versioned.
	Settings  mirror.Settings   `json:"settings"`
	Versioned VersionedSettings `json:"versioned"`
	// Limits of the safety guards; zero fields take the defaults.
	Limits guard.Limits `json:"limits"`
	// Unattended is what a run does when a guard trips and nobody answers
	// within a day: "cancel" (default) or "apply".
	Unattended string `json:"unattended,omitempty"`
	Notify     string `json:"notify"`
	// UseNonEmpty lets the backup start in a folder that already has
	// files. A mirror then removes (to its recycle area) what the source
	// does not have.
	UseNonEmpty bool `json:"useNonEmpty,omitempty"`
	// Limit caps the bytes per second written to the target; 0 is none.
	Limit int64 `json:"limit,omitempty"`
	// Checks are the health checks the job runs by itself.
	Checks Checks `json:"checks"`
	// Copies keep the backup in more places (copies.go); they change
	// through AddCopy, UpdateCopy and RemoveCopy only.
	Copies  []Copy    `json:"copies,omitempty"`
	Paused  bool      `json:"paused"`
	Created time.Time `json:"created"`
	Updated time.Time `json:"updated"`

	// Passphrase and RecoveryKit unlock an encrypted versioned backup when
	// a job is added: a new backup is encrypted with Passphrase, an
	// existing one is opened with either. They are sealed into the
	// secrets table and never stored or shown with the job.
	Passphrase  string `json:"-"`
	RecoveryKit string `json:"-"`
}

// VersionedSettings tune a versioned job.
type VersionedSettings struct {
	// Retention decides which snapshots stay after each run; empty keeps
	// all of them.
	Retention repo.Policy `json:"retention"`
	// Encrypted is chosen when the backup is made and cannot change.
	Encrypted bool `json:"encrypted"`
	// RehashDays reads unchanged files in full again after this many days,
	// to find bit rot; 0 never does.
	RehashDays int      `json:"rehashDays"`
	Exclude    []string `json:"exclude,omitempty"`
	// Recovery keeps recovery records worth about this percentage of the
	// data, so damage to the backup can be repaired; 0 keeps none.
	Recovery int `json:"recovery"`
}

// DefaultVersioned are the settings of a new versioned job.
func DefaultVersioned() VersionedSettings {
	return VersionedSettings{Retention: repo.DefaultPolicy, RehashDays: 90, Recovery: recovery.DefaultPercent}
}

// minPassphrase is the shortest passphrase a new encrypted backup takes.
const minPassphrase = 8

// JobState is what the manager remembers about a job between runs.
type JobState struct {
	// LastScheduled is when the scheduler last started the job; the next
	// scheduled run is the schedule's first time after it.
	LastScheduled time.Time `json:"lastScheduled"`
	LastRun       string    `json:"lastRun,omitempty"` // key of the last run record
	LastStatus    string    `json:"lastStatus,omitempty"`
	LastFinished  time.Time `json:"lastFinished"`
	LastSuccess   time.Time `json:"lastSuccess"`
	// LastPrune is when a versioned job last freed the space of removed
	// snapshots.
	LastPrune time.Time `json:"lastPrune"`
	// LastScrub is when the last scheduled health check started, and
	// ScrubRound when one last finished reading the whole backup.
	LastScrub  time.Time `json:"lastScrub"`
	ScrubRound time.Time `json:"scrubRound"`
	// LastDrill is when the last restore test started.
	LastDrill time.Time `json:"lastDrill"`
	// Damage is set while damage that a check, a health check or a
	// restore test found is not repaired.
	Damage *Damage `json:"damage,omitempty"`
	// SourceAlert and TargetAlert name the disk warnings the job already
	// acted on, so each is acted on once.
	SourceAlert string `json:"sourceAlert,omitempty"`
	TargetAlert string `json:"targetAlert,omitempty"`
	// Copies are the states of the job's copies, by copy id.
	Copies map[string]CopyState `json:"copies,omitempty"`
}

// normalize fills defaults and settles fields that follow others.
func (j *Job) normalize() {
	j.Name = strings.TrimSpace(j.Name)
	j.Source = strings.TrimSpace(j.Source)
	j.Target = strings.TrimSpace(j.Target)
	if j.Notify == "" {
		j.Notify = NotifyFailures
	}
	if j.Unattended == "" {
		j.Unattended = "cancel"
	}
	if j.Kind == KindVersioned {
		j.Settings = mirror.Settings{}
		var ex []string
		for _, e := range j.Versioned.Exclude {
			if e = strings.TrimSpace(e); e != "" {
				ex = append(ex, e)
			}
		}
		j.Versioned.Exclude = ex
		return
	}
	j.Versioned = VersionedSettings{}
	if j.Settings.Mode == "" || j.Settings.Mode != mirror.Mode(j.Kind) {
		keep := j.Settings
		j.Settings = mirror.DefaultSettings(mirror.Mode(j.Kind))
		j.Settings.RecycleDays = keep.RecycleDays
		j.Settings.RehashDays = keep.RehashDays
		j.Settings.ReadBack = keep.ReadBack
		j.Settings.Exclude = keep.Exclude
		j.Settings.Recovery = keep.Recovery
		if j.Kind == KindSync {
			if keep.Deletion != "" {
				j.Settings.Deletion = keep.Deletion
				j.Settings.KeepDays = keep.KeepDays
			}
			if keep.Overwrite != "" {
				j.Settings.Overwrite = keep.Overwrite
			}
		}
	}
	if j.Kind == KindMirror {
		j.Settings.Deletion = mirror.DeleteFollow
		j.Settings.Overwrite = mirror.OverwriteReplace
		j.Settings.KeepDays = 0
	}
	var ex []string
	for _, e := range j.Settings.Exclude {
		if e = strings.TrimSpace(e); e != "" {
			ex = append(ex, e)
		}
	}
	j.Settings.Exclude = ex
}

// Validate checks a job's own fields. Whether the owner may use the folders
// is checked against the drives when the job is saved.
func (j *Job) Validate() error {
	if j.Name == "" {
		return errors.New("give the backup a name")
	}
	if utf8.RuneCountInString(j.Name) > maxNameLength {
		return fmt.Errorf("the name is longer than %d characters", maxNameLength)
	}
	if j.Kind != KindMirror && j.Kind != KindSync && j.Kind != KindVersioned {
		return fmt.Errorf("unknown kind of backup %q", j.Kind)
	}
	for _, p := range []struct{ what, path string }{{"folder to back up", j.Source}, {"backup folder", j.Target}} {
		if p.path == "" {
			return fmt.Errorf("pick the %s", p.what)
		}
		if len(p.path) > maxPathLength || !strings.Contains(p.path, ":/") || strings.ContainsRune(p.path, 0) {
			return fmt.Errorf("%q is not a path on a drive", p.path)
		}
	}
	if IsRemoteTarget(j.Source) {
		return errors.New("the folder to back up must be on a drive of this server")
	}
	if strings.HasPrefix(j.Source, "system:") && j.Source != SystemSource {
		return fmt.Errorf("%q is not a folder that can be backed up", j.Source)
	}
	if IsRemoteTarget(j.Target) {
		_, folder, ok := splitRemoteTarget(j.Target)
		if !ok {
			return fmt.Errorf("%q is not a folder on a backup server", j.Target)
		}
		if err := checkRemoteFolder(folder); err != nil {
			return err
		}
		if j.Schedule.Type == ScheduleConnected {
			return errors.New("\"when the drive is connected\" works with drives of this server, not with backup servers")
		}
	}
	if overlaps(j.Source, j.Target) {
		return errors.New("the backup folder must not be inside the folder it backs up, nor the other way round")
	}
	if err := j.Schedule.Validate(); err != nil {
		return err
	}
	if j.Schedule.Type == ScheduleAfter {
		return errors.New("only a copy of a backup runs after a backup")
	}
	if j.Schedule.Type == ScheduleLive && (j.Kind == KindVersioned || j.Source == SystemSource) {
		return errors.New("only mirror and sync backups of a folder follow changes as they happen")
	}
	if j.Kind == KindVersioned {
		if err := j.Versioned.Retention.Validate(); err != nil {
			return err
		}
		if j.Versioned.RehashDays < 0 || j.Versioned.RehashDays > 3650 {
			return errors.New("the days between full reads must be 0 to 3650")
		}
		if !recovery.ValidPercent(j.Versioned.Recovery) {
			return errRecoveryPercent
		}
		if _, err := scan.NewFilter(j.Versioned.Exclude); err != nil {
			return err
		}
	} else if !recovery.ValidPercent(j.Settings.Recovery) {
		return errRecoveryPercent
	} else if err := j.Settings.Validate(); err != nil {
		return err
	}
	switch j.Notify {
	case NotifyFailures, NotifyWarnings, NotifyAlways, NotifyNever:
	default:
		return fmt.Errorf("unknown notification level %q", j.Notify)
	}
	if j.Unattended != "cancel" && j.Unattended != "apply" {
		return fmt.Errorf("unknown unattended answer %q", j.Unattended)
	}
	if j.Limit < 0 {
		return errors.New("the speed limit must not be negative")
	}
	// They hold the password hashes and the keys of the server's
	// accounts, drives and backups, so no copy of them is ever readable
	// without a passphrase, wherever it goes.
	if j.Source == SystemSource && (j.Kind != KindVersioned || !j.Versioned.Encrypted) {
		return errors.New("the server's settings and accounts are backed up only as an encrypted versioned backup")
	}
	return j.Checks.Validate()
}

// cleanVPath gives a virtual path one form: no trailing slash except after
// the drive, no doubled slashes.
func cleanVPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	drive, rest, ok := strings.Cut(p, ":/")
	if !ok {
		return p
	}
	var parts []string
	for _, e := range strings.Split(rest, "/") {
		if e != "" && e != "." {
			parts = append(parts, e)
		}
	}
	return drive + ":/" + strings.Join(parts, "/")
}

// overlaps reports whether one virtual path is inside the other (or the
// same). Drive ids compare as written; names compare without case, since
// many drives ignore it.
func overlaps(a, b string) bool {
	a = strings.ToLower(strings.TrimSuffix(cleanVPath(a), "/")) + "/"
	b = strings.ToLower(strings.TrimSuffix(cleanVPath(b), "/")) + "/"
	return strings.HasPrefix(a, b) || strings.HasPrefix(b, a)
}

// realOverlap is overlaps for two local folders on this machine.
func realOverlap(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	a = strings.ToLower(strings.TrimSuffix(strings.ReplaceAll(a, "\\", "/"), "/")) + "/"
	b = strings.ToLower(strings.TrimSuffix(strings.ReplaceAll(b, "\\", "/"), "/")) + "/"
	return strings.HasPrefix(a, b) || strings.HasPrefix(b, a)
}
