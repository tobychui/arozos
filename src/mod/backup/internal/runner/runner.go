// Package runner holds what every engine needs while it runs: sending events
// and log records, and limiting the write rate.
package runner

import (
	"context"
	"io"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup"
)

// progressEvery is how often progress events are sent at most.
const progressEvery = 250 * time.Millisecond

// Reporter sends a run's events to the host's callback and logger. Its
// methods are safe for concurrent use.
type Reporter struct {
	opts *backup.Options
	run  string

	mu       sync.Mutex
	phase    backup.Phase
	prog     backup.Progress
	lastSent time.Time
}

// New returns a reporter for the run with the given id.
func New(opts *backup.Options, runID string) *Reporter {
	return &Reporter{opts: opts, run: runID}
}

func (r *Reporter) send(e backup.Event) {
	if r.opts == nil || r.opts.Events == nil {
		return
	}
	e.Time = r.opts.Now()
	r.opts.Events(e)
}

// Start begins a phase and resets the counters; a total of -1 is unknown.
func (r *Reporter) Start(phase backup.Phase, filesTotal, bytesTotal int64) {
	r.mu.Lock()
	r.phase = phase
	r.prog = backup.Progress{FilesTotal: filesTotal, BytesTotal: bytesTotal}
	r.lastSent = time.Now()
	prog := r.prog
	r.mu.Unlock()
	r.opts.Log().Debug("phase started", "run", r.run, "phase", string(phase))
	r.send(backup.Event{Kind: backup.EventPhaseStart, Phase: phase, Progress: prog})
}

// End finishes the current phase.
func (r *Reporter) End() {
	r.mu.Lock()
	phase, prog := r.phase, r.prog
	r.mu.Unlock()
	r.opts.Log().Debug("phase ended", "run", r.run, "phase", string(phase),
		"files", prog.FilesDone, "bytes", prog.BytesDone)
	r.send(backup.Event{Kind: backup.EventPhaseEnd, Phase: phase, Progress: prog})
}

// Add moves the counters and sends a progress event when one is due.
func (r *Reporter) Add(files, bytes int64, path string) {
	r.mu.Lock()
	r.prog.FilesDone += files
	r.prog.BytesDone += bytes
	now := time.Now()
	due := now.Sub(r.lastSent) >= progressEvery
	if due {
		r.lastSent = now
	}
	phase, prog := r.phase, r.prog
	r.mu.Unlock()
	if due {
		r.send(backup.Event{Kind: backup.EventProgress, Phase: phase, Path: path, Progress: prog})
	}
}

// Progress returns the counters of the current phase.
func (r *Reporter) Progress() backup.Progress {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.prog
}

// FileError reports one file the run could not handle; the run goes on.
func (r *Reporter) FileError(path, message string, err error) {
	r.mu.Lock()
	phase, prog := r.phase, r.prog
	r.mu.Unlock()
	r.opts.Log().Warn(message, "run", r.run, "path", path, "err", err)
	r.send(backup.Event{Kind: backup.EventFileError, Phase: phase, Path: path, Message: message, Err: err, Progress: prog})
}

// Warning reports something the user should know; the run goes on.
func (r *Reporter) Warning(path, message string) {
	r.mu.Lock()
	phase, prog := r.phase, r.prog
	r.mu.Unlock()
	r.opts.Log().Warn(message, "run", r.run, "path", path)
	r.send(backup.Event{Kind: backup.EventWarning, Phase: phase, Path: path, Message: message, Progress: prog})
}

// Info logs a line about the run.
func (r *Reporter) Info(message string, args ...any) {
	r.opts.Log().Info(message, append([]any{"run", r.run}, args...)...)
}

// Limiter caps a byte rate with a token bucket. A nil *Limiter does not
// limit. Its methods are safe for concurrent use.
type Limiter struct {
	rate  float64 // bytes per second
	burst float64

	mu     sync.Mutex
	tokens float64
	last   time.Time
	now    func() time.Time
	sleep  func(ctx context.Context, d time.Duration) error
}

// NewLimiter returns a limiter for bytesPerSecond, or nil for 0 or less.
func NewLimiter(bytesPerSecond int64) *Limiter {
	if bytesPerSecond <= 0 {
		return nil
	}
	burst := float64(bytesPerSecond) / 4
	if burst < 32<<10 {
		burst = 32 << 10
	}
	return &Limiter{rate: float64(bytesPerSecond), burst: burst, tokens: burst, last: time.Now(), now: time.Now, sleep: sleepCtx}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Wait blocks until n bytes may pass.
func (l *Limiter) Wait(ctx context.Context, n int) error {
	if l == nil || n <= 0 {
		return ctx.Err()
	}
	l.mu.Lock()
	now := l.now()
	l.tokens += now.Sub(l.last).Seconds() * l.rate
	l.last = now
	if l.tokens > l.burst {
		l.tokens = l.burst
	}
	l.tokens -= float64(n)
	var wait time.Duration
	if l.tokens < 0 {
		wait = time.Duration(-l.tokens / l.rate * float64(time.Second))
	}
	l.mu.Unlock()
	if wait > 0 {
		return l.sleep(ctx, wait)
	}
	return ctx.Err()
}

// Reader returns r, slowed down to the limiter's rate.
func (l *Limiter) Reader(ctx context.Context, r io.Reader) io.Reader {
	if l == nil {
		return r
	}
	return &limitedReader{ctx: ctx, r: r, l: l}
}

type limitedReader struct {
	ctx context.Context
	r   io.Reader
	l   *Limiter
}

func (lr *limitedReader) Read(p []byte) (int, error) {
	if max := int(lr.l.burst); len(p) > max {
		p = p[:max]
	}
	n, err := lr.r.Read(p)
	if n > 0 {
		if werr := lr.l.Wait(lr.ctx, n); werr != nil {
			return n, werr
		}
	}
	return n, err
}
