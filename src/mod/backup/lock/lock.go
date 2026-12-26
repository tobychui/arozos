// Package lock keeps two runs from writing to one backup location at once,
// across processes and machines, on any backend.
//
// Backends cannot all create an object only if it does not exist, so a lock
// is taken in three steps: write our lock object, wait a moment (Settle), and
// list the lock folder. Of the unexpired locks, the oldest wins (start time,
// then id); everyone else removes their own lock and gives up with ErrLocked.
// Two runs that start within Settle of each other both see both locks and
// agree on the winner. A holder rewrites its lock every TTL/3 with a new
// expiry, so a crashed run blocks the location for at most TTL.
package lock

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
)

// Dir is the folder holding lock objects (FORMAT.md 3.3).
const Dir = ".arozbackup/locks"

// maxLockSize is the largest lock object a reader accepts.
const maxLockSize = 64 << 10

// ErrLocked is returned when another run holds the location. The error is a
// *HeldError, which says who.
var ErrLocked = errors.New("another run is using this backup location")

// HeldError reports the lock that is in the way.
type HeldError struct {
	Holder Info
}

func (e *HeldError) Error() string {
	h := e.Holder
	return fmt.Sprintf("%v: %s on %s (process %d) since %s, until %s at the latest",
		ErrLocked, h.Op, h.Host, h.PID, h.Started.Format(time.RFC3339), h.Expires.Format(time.RFC3339))
}

// Unwrap makes errors.Is(err, ErrLocked) work.
func (e *HeldError) Unwrap() error {
	return ErrLocked
}

// Info is the content of a lock object.
type Info struct {
	ID      string    `json:"id"`      // unique per lock
	Op      string    `json:"op"`      // what the holder is doing, such as "mirror"
	Host    string    `json:"host"`    // machine name
	PID     int       `json:"pid"`     // process id on that machine
	Started time.Time `json:"started"` // when the lock was taken
	Expires time.Time `json:"expires"` // after this, the lock may be ignored
}

// Options tune a lock. Zero fields take the defaults.
type Options struct {
	Op     string           // default "run"
	Host   string           // default os.Hostname()
	TTL    time.Duration    // default 10 minutes
	Settle time.Duration    // default 2 seconds; tests set a tiny value
	Clock  func() time.Time // default time.Now
}

func (o Options) withDefaults() Options {
	if o.Op == "" {
		o.Op = "run"
	}
	if o.Host == "" {
		o.Host, _ = os.Hostname()
		if o.Host == "" {
			o.Host = "unknown"
		}
	}
	if o.TTL <= 0 {
		o.TTL = 10 * time.Minute
	}
	if o.Settle == 0 {
		o.Settle = 2 * time.Second
	}
	if o.Clock == nil {
		o.Clock = time.Now
	}
	return o
}

// Lock is a held lock. Release it when done.
type Lock struct {
	store backend.Store
	opts  Options
	name  string

	mu   sync.Mutex
	info Info
	err  error // the last refresh failure
	lost bool

	stop chan struct{}
	done chan struct{}
}

func objectName(id string) string {
	return Dir + "/" + id + ".json"
}

func newID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

func validID(id string) bool {
	if len(id) != 16 {
		return false
	}
	for _, c := range []byte(id) {
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func write(ctx context.Context, s backend.Store, info Info) error {
	data, err := json.Marshal(info)
	if err != nil {
		return err
	}
	return s.Put(ctx, objectName(info.ID), bytes.NewReader(data), int64(len(data)))
}

// Acquire takes the lock of a location, or returns ErrLocked (a *HeldError).
func Acquire(ctx context.Context, s backend.Store, opts Options) (*Lock, error) {
	ls, err := AcquireAll(ctx, []backend.Store{s}, opts)
	if err != nil {
		return nil, err
	}
	return ls[0], nil
}

// AcquireAll takes the locks of several different locations, all or none,
// waiting Settle once for all of them instead of once for each. Every lock
// object of one call has the same id and start time, so two runs that
// reach for the same locations agree on one winner everywhere.
func AcquireAll(ctx context.Context, stores []backend.Store, opts Options) ([]*Lock, error) {
	opts = opts.withDefaults()
	now := opts.Clock().UTC()
	info := Info{
		ID:      newID(),
		Op:      opts.Op,
		Host:    opts.Host,
		PID:     os.Getpid(),
		Started: now,
		Expires: now.Add(opts.TTL),
	}
	// Fail fast, without writing, while someone holds a location.
	for _, s := range stores {
		if holder, ok, err := winner(ctx, s, now, ""); err != nil {
			return nil, err
		} else if ok {
			return nil, &HeldError{Holder: holder}
		}
	}
	written := 0
	undo := func() {
		for _, s := range stores[:written] {
			_ = s.Delete(context.WithoutCancel(ctx), objectName(info.ID))
		}
	}
	for _, s := range stores {
		written++ // a write that failed half way is removed too
		if err := write(ctx, s, info); err != nil {
			undo()
			return nil, fmt.Errorf("write lock: %w", err)
		}
	}
	if opts.Settle > 0 {
		t := time.NewTimer(opts.Settle)
		select {
		case <-ctx.Done():
			t.Stop()
			undo()
			return nil, ctx.Err()
		case <-t.C:
		}
	}
	for _, s := range stores {
		holder, ok, err := winner(ctx, s, opts.Clock().UTC(), "")
		if err == nil && (!ok || holder.ID != info.ID) {
			if !ok {
				err = errors.New("lock vanished while it was being taken")
			} else {
				err = &HeldError{Holder: holder}
			}
		}
		if err != nil {
			undo()
			return nil, err
		}
	}
	out := make([]*Lock, len(stores))
	for i, s := range stores {
		out[i] = &Lock{store: s, opts: opts, name: objectName(info.ID), info: info, stop: make(chan struct{}), done: make(chan struct{})}
		go out[i].refresh()
	}
	return out, nil
}

// winner returns the unexpired lock that holds the location, skipping the
// lock with id skip.
func winner(ctx context.Context, s backend.Store, now time.Time, skip string) (Info, bool, error) {
	locks, err := List(ctx, s)
	if err != nil {
		return Info{}, false, err
	}
	var live []Info
	for _, l := range locks {
		if l.ID != skip && now.Before(l.Expires) {
			live = append(live, l)
		}
	}
	if len(live) == 0 {
		return Info{}, false, nil
	}
	sort.Slice(live, func(i, j int) bool {
		if !live[i].Started.Equal(live[j].Started) {
			return live[i].Started.Before(live[j].Started)
		}
		return live[i].ID < live[j].ID
	})
	return live[0], true, nil
}

// List returns every readable lock object, expired or not. Damaged objects
// are skipped: a lock that cannot be read cannot be honoured.
func List(ctx context.Context, s backend.Store) ([]Info, error) {
	var names []string
	err := s.List(ctx, Dir+"/", func(info backend.Info) error {
		names = append(names, info.Name)
		return nil
	})
	if err != nil {
		return nil, err
	}
	var out []Info
	for _, name := range names {
		id := strings.TrimSuffix(strings.TrimPrefix(name, Dir+"/"), ".json")
		if !validID(id) || objectName(id) != name {
			continue
		}
		info, err := read(ctx, s, name)
		if err != nil {
			if errors.Is(err, backend.ErrNotExist) || errors.Is(err, errDamaged) {
				continue
			}
			return nil, err
		}
		if info.ID != id {
			continue
		}
		out = append(out, info)
	}
	return out, nil
}

var errDamaged = errors.New("damaged lock")

func read(ctx context.Context, s backend.Store, name string) (Info, error) {
	rc, err := s.Get(ctx, name, 0, -1)
	if err != nil {
		return Info{}, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxLockSize+1))
	if err != nil {
		return Info{}, err
	}
	var info Info
	if len(data) > maxLockSize || json.Unmarshal(data, &info) != nil || info.Started.IsZero() || info.Expires.IsZero() {
		return Info{}, errDamaged
	}
	return info, nil
}

// Break removes lock objects: expired ones, or all of them when all is set
// (for a person who knows the holder is gone). It returns how many.
func Break(ctx context.Context, s backend.Store, now time.Time, all bool) (int, error) {
	locks, err := List(ctx, s)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, l := range locks {
		if all || !now.Before(l.Expires) {
			if err := s.Delete(ctx, objectName(l.ID)); err != nil {
				return n, err
			}
			n++
		}
	}
	return n, nil
}

// errBroken is what Check reports once the lock object was removed.
var errBroken = errors.New("the lock on the backup location was removed by someone else (arozbackup unlock -all); this run stops")

func (l *Lock) refresh() {
	defer close(l.done)
	every := l.opts.TTL / 3
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-l.stop:
			return
		case <-t.C:
		}
		l.mu.Lock()
		info := l.info
		info.Expires = l.opts.Clock().UTC().Add(l.opts.TTL)
		l.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), every)
		// A lock object that is gone was broken on purpose ("arozbackup
		// unlock -all"): stop at once rather than write it back and
		// fight whoever took over.
		_, err := l.store.Stat(ctx, l.name)
		if errors.Is(err, backend.ErrNotExist) {
			cancel()
			l.mu.Lock()
			l.lost, l.err = true, errBroken
			l.mu.Unlock()
			return
		}
		err = write(ctx, l.store, info)
		cancel()
		l.mu.Lock()
		if err != nil {
			l.err = err
			if !l.opts.Clock().Before(l.info.Expires) {
				l.lost = true // others may have taken over by now
			}
		} else {
			l.info, l.err = info, nil
		}
		l.mu.Unlock()
	}
}

// Info returns the lock as last written.
func (l *Lock) Info() Info {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.info
}

// Check returns an error once the lock may have been lost: it could not be
// renewed before it expired. A run checks it before each step that writes.
func (l *Lock) Check() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lost {
		if l.err == errBroken {
			return errBroken
		}
		return fmt.Errorf("the lock on the backup location expired before it could be renewed: %v", l.err)
	}
	return nil
}

// Release stops renewing and removes the lock object.
func (l *Lock) Release(ctx context.Context) error {
	l.mu.Lock()
	select {
	case <-l.stop:
		l.mu.Unlock()
		return nil // already released
	default:
		close(l.stop)
	}
	l.mu.Unlock()
	<-l.done
	return l.store.Delete(ctx, l.name)
}
