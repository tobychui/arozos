package backup

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"time"

	"imuslab.com/arozos/mod/backup/guard"
)

// ErrStoppedByGuard: a safety guard found something alarming in the plan and
// the host (or the default answer) chose to cancel. Nothing was changed.
var ErrStoppedByGuard = errors.New("stopped by a safety guard")

// Options are what a host passes to every run. The zero value works: no
// logging, no events, guard findings cancel the run, no rate limit.
type Options struct {
	// Logger receives the library's log records. Nil discards them.
	Logger *slog.Logger

	// Events receives progress and file errors (see Event). It is called
	// from the goroutine doing the work, so it must return quickly.
	Events func(Event)

	// Decide is asked when a safety guard trips, before the target is
	// touched. It may take as long as it likes (a host can ask a person);
	// the run waits. Nil means Cancel.
	Decide func(context.Context, guard.Report) guard.Decision

	// Limit caps the bytes per second written to the target. 0 is no limit.
	Limit int64

	// CacheDir is a local folder for temporary files, such as the sorted
	// list a mirror run builds while it scans. "" uses os.TempDir().
	CacheDir string

	// Host names this machine in locks and run records. "" uses
	// os.Hostname().
	Host string

	// Clock returns the current time. Nil uses time.Now. Tests set it to
	// check time-based policies (recycle expiry, keep N days).
	Clock func() time.Time

	// LockWait is how long a run waits after writing its lock before it
	// checks for a competing run (see package lock). 0 means 2 seconds; a
	// host that is sure nothing else writes to its targets may lower it.
	LockWait time.Duration
}

// Now returns the current time from Clock.
func (o *Options) Now() time.Time {
	if o != nil && o.Clock != nil {
		return o.Clock()
	}
	return time.Now()
}

// Log returns Logger, or a logger that discards everything.
func (o *Options) Log() *slog.Logger {
	if o != nil && o.Logger != nil {
		return o.Logger
	}
	return slog.New(slog.DiscardHandler)
}

// HostName returns Host, or the machine's host name.
func (o *Options) HostName() string {
	if o != nil && o.Host != "" {
		return o.Host
	}
	if h, err := os.Hostname(); err == nil && h != "" {
		return h
	}
	return "unknown"
}

// TempDir returns CacheDir, or the system's temporary folder.
func (o *Options) TempDir() string {
	if o != nil && o.CacheDir != "" {
		return o.CacheDir
	}
	return os.TempDir()
}

// Ask calls Decide, treating a nil Decide as Cancel.
func (o *Options) Ask(ctx context.Context, r guard.Report) guard.Decision {
	if o == nil || o.Decide == nil {
		return guard.Cancel
	}
	return o.Decide(ctx, r)
}
