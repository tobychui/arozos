// Package faulty wraps a backend and injects failures, delays and bit rot, so
// tests can prove that a run resumes after a failure and that a target never
// ends up inconsistent.
//
//	tree := faulty.NewTree(inner)
//	tree.Add(faulty.Rule{Op: faulty.OpPut, Nth: 3})             // the 3rd Put fails
//	tree.Add(faulty.Rule{Op: faulty.OpPut, CutAfter: 4096})     // a Put dies after 4 KiB
//	tree.Add(faulty.Rule{Op: faulty.OpGet, Corrupt: true})      // reads return a flipped bit
//
// With no rules it is a transparent wrapper.
package faulty

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
)

// ErrInjected is the error a rule returns when it sets no error of its own.
var ErrInjected = errors.New("faulty: injected failure")

// Op names a backend method.
type Op string

// The operations rules can target.
const (
	OpStat       Op = "Stat"
	OpGet        Op = "Get"
	OpPut        Op = "Put"
	OpDelete     Op = "Delete"
	OpList       Op = "List"
	OpMkdirAll   Op = "MkdirAll"
	OpRename     Op = "Rename"
	OpSetModTime Op = "SetModTime"
	OpSetMode    Op = "SetMode"
	OpReadDir    Op = "ReadDir"
	OpRemoveDir  Op = "RemoveDir"
)

// Rule describes one fault. A rule matches calls of its Op whose name passes
// Match; it fires on the Nth matching call, or on every one when Nth is 0.
// When several rules fire on one call, the first one added wins.
type Rule struct {
	Op    Op
	Match func(name string) bool // nil matches every name
	Nth   int                    // 1-based; 0 means every matching call

	// Delay waits before the call (or until the context is done).
	Delay time.Duration

	// Err is the error to fail with; ErrInjected when nil and the rule has
	// no other effect.
	Err error

	// CutAfter (Put only) lets the inner backend receive this many bytes and
	// then fails the stream, like a connection dropping mid-upload.
	CutAfter int64

	// Corrupt (Get only) flips the lowest bit of the byte at CorruptAt in the
	// returned stream, like bit rot on the disk.
	Corrupt   bool
	CorruptAt int64
}

// Call records one call that reached the wrapper.
type Call struct {
	Op       Op
	Name     string
	Injected bool // a rule fired on this call
}

type ruleState struct {
	Rule
	seen int
}

// Store wraps a backend.Store.
type Store struct {
	inner backend.Store
	mu    sync.Mutex
	rules []*ruleState
	calls []Call
	caps  func(backend.Capabilities) backend.Capabilities
}

var _ backend.Store = (*Store)(nil)

// NewStore wraps inner.
func NewStore(inner backend.Store) *Store {
	return &Store{inner: inner}
}

// Add appends a rule.
func (s *Store) Add(r Rule) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rules = append(s.rules, &ruleState{Rule: r})
}

// Reset removes every rule and forgets recorded calls.
func (s *Store) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rules = nil
	s.calls = nil
}

// SetCapabilities makes Capabilities report fn(inner capabilities), so a test
// can, for example, treat a case-sensitive folder as case-insensitive.
func (s *Store) SetCapabilities(fn func(backend.Capabilities) backend.Capabilities) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.caps = fn
}

// Calls returns the calls recorded so far.
func (s *Store) Calls() []Call {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Call(nil), s.calls...)
}

// fire records a call and returns the rule that fires on it, if any.
func (s *Store) fire(op Op, name string) *Rule {
	s.mu.Lock()
	defer s.mu.Unlock()
	var fired *Rule
	for _, r := range s.rules {
		if r.Op != op || (r.Match != nil && !r.Match(name)) {
			continue
		}
		r.seen++
		if fired == nil && (r.Nth == 0 || r.Nth == r.seen) {
			rule := r.Rule
			fired = &rule
		}
	}
	s.calls = append(s.calls, Call{Op: op, Name: name, Injected: fired != nil})
	return fired
}

// before applies a fired rule's delay and returns the error to fail with, or
// nil when the call should go through (possibly with a Put or Get effect).
func before(ctx context.Context, r *Rule) error {
	if r == nil {
		return nil
	}
	if r.Delay > 0 {
		timer := time.NewTimer(r.Delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	if r.CutAfter > 0 || r.Corrupt {
		return nil
	}
	if r.Err != nil {
		return r.Err
	}
	if r.Delay > 0 {
		return nil // a pure delay
	}
	return ErrInjected
}

func ruleErr(r *Rule) error {
	if r.Err != nil {
		return r.Err
	}
	return ErrInjected
}

// Stat implements backend.Store.
func (s *Store) Stat(ctx context.Context, name string) (backend.Info, error) {
	if err := before(ctx, s.fire(OpStat, name)); err != nil {
		return backend.Info{}, err
	}
	return s.inner.Stat(ctx, name)
}

// Get implements backend.Store.
func (s *Store) Get(ctx context.Context, name string, off, length int64) (io.ReadCloser, error) {
	r := s.fire(OpGet, name)
	if err := before(ctx, r); err != nil {
		return nil, err
	}
	rc, err := s.inner.Get(ctx, name, off, length)
	if err != nil || r == nil || !r.Corrupt {
		return rc, err
	}
	return &flipReader{rc: rc, at: r.CorruptAt}, nil
}

// Put implements backend.Store.
func (s *Store) Put(ctx context.Context, name string, src io.Reader, size int64) error {
	r := s.fire(OpPut, name)
	if err := before(ctx, r); err != nil {
		return err
	}
	if r != nil && r.CutAfter > 0 {
		src = &cutReader{r: src, left: r.CutAfter, err: ruleErr(r)}
	}
	return s.inner.Put(ctx, name, src, size)
}

// Delete implements backend.Store.
func (s *Store) Delete(ctx context.Context, name string) error {
	if err := before(ctx, s.fire(OpDelete, name)); err != nil {
		return err
	}
	return s.inner.Delete(ctx, name)
}

// List implements backend.Store.
func (s *Store) List(ctx context.Context, prefix string, fn func(backend.Info) error) error {
	if err := before(ctx, s.fire(OpList, prefix)); err != nil {
		return err
	}
	return s.inner.List(ctx, prefix, fn)
}

// Capabilities implements backend.Store.
func (s *Store) Capabilities() backend.Capabilities {
	s.mu.Lock()
	fn := s.caps
	s.mu.Unlock()
	if fn != nil {
		return fn(s.inner.Capabilities())
	}
	return s.inner.Capabilities()
}

// CleanTemp passes through to the inner backend when it can clean up.
func (s *Store) CleanTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	if c, ok := s.inner.(backend.TempCleaner); ok {
		return c.CleanTemp(ctx, olderThan)
	}
	return 0, nil
}

// Close implements backend.Store.
func (s *Store) Close() error {
	return s.inner.Close()
}

// Tree wraps a backend.Tree. Rules and calls are shared with its Store half.
type Tree struct {
	*Store
	tree backend.Tree
}

var _ backend.Tree = (*Tree)(nil)

// NewTree wraps inner.
func NewTree(inner backend.Tree) *Tree {
	return &Tree{Store: NewStore(inner), tree: inner}
}

// MkdirAll implements backend.Tree.
func (t *Tree) MkdirAll(ctx context.Context, dir string) error {
	if err := before(ctx, t.fire(OpMkdirAll, dir)); err != nil {
		return err
	}
	return t.tree.MkdirAll(ctx, dir)
}

// Rename implements backend.Tree. Rules match the source name.
func (t *Tree) Rename(ctx context.Context, from, to string) error {
	if err := before(ctx, t.fire(OpRename, from)); err != nil {
		return err
	}
	return t.tree.Rename(ctx, from, to)
}

// SetModTime implements backend.Tree.
func (t *Tree) SetModTime(ctx context.Context, name string, when time.Time) error {
	if err := before(ctx, t.fire(OpSetModTime, name)); err != nil {
		return err
	}
	return t.tree.SetModTime(ctx, name, when)
}

// SetMode implements backend.ModeSetter when the inner tree does.
func (t *Tree) SetMode(ctx context.Context, name string, mode fs.FileMode) error {
	if err := before(ctx, t.fire(OpSetMode, name)); err != nil {
		return err
	}
	m := backend.Modes(t.tree)
	if m == nil {
		return errors.ErrUnsupported
	}
	return m.SetMode(ctx, name, mode)
}

// ReadDir implements backend.Tree.
func (t *Tree) ReadDir(ctx context.Context, dir string) ([]backend.Info, error) {
	if err := before(ctx, t.fire(OpReadDir, dir)); err != nil {
		return nil, err
	}
	return t.tree.ReadDir(ctx, dir)
}

// RemoveDir implements backend.Tree.
func (t *Tree) RemoveDir(ctx context.Context, dir string) error {
	if err := before(ctx, t.fire(OpRemoveDir, dir)); err != nil {
		return err
	}
	return t.tree.RemoveDir(ctx, dir)
}

// cutReader passes left bytes and then fails.
type cutReader struct {
	r    io.Reader
	left int64
	err  error
}

func (c *cutReader) Read(p []byte) (int, error) {
	if c.left <= 0 {
		return 0, c.err
	}
	if int64(len(p)) > c.left {
		p = p[:c.left]
	}
	n, err := c.r.Read(p)
	c.left -= int64(n)
	return n, err
}

// flipReader flips one bit at a stream offset.
type flipReader struct {
	rc  io.ReadCloser
	at  int64
	pos int64
}

func (f *flipReader) Read(p []byte) (int, error) {
	n, err := f.rc.Read(p)
	if f.at >= f.pos && f.at < f.pos+int64(n) {
		p[f.at-f.pos] ^= 1
	}
	f.pos += int64(n)
	return n, err
}

func (f *flipReader) Close() error {
	return f.rc.Close()
}
