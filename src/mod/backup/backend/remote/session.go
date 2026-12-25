package remote

import (
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
)

// ErrAuth is returned when the server refuses the account or its secret.
var ErrAuth = errors.New("the server refused the user name, password or key")

// ErrClosed is returned after Close.
var ErrClosed = errors.New("the connection to the server was closed")

// Conn is one connection of a protocol: the client, how to close it, and
// a channel closed when the connection dies (nil when the protocol cannot
// tell; Session then asks Broken).
type Conn[C any] struct {
	Client C
	Close  func() error
	Done   <-chan struct{}
}

// Session keeps one connection of a protocol whose client takes requests
// from many goroutines (SFTP, SMB), and dials again once it breaks, since
// a backup may run for hours and a NAS may restart in between.
type Session[C any] struct {
	dial func(ctx context.Context) (Conn[C], error)
	// broken tells a failure of the connection from a refused request.
	broken func(error) bool

	mu     sync.Mutex
	cur    *Conn[C]
	closed bool
}

// NewSession makes a session; broken may be nil (IsNetError).
func NewSession[C any](dial func(ctx context.Context) (Conn[C], error), broken func(error) bool) *Session[C] {
	if broken == nil {
		broken = IsNetError
	}
	return &Session[C]{dial: dial, broken: broken}
}

func (s *Session[C]) get(ctx context.Context) (*Conn[C], error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrClosed
	}
	if s.cur != nil && !dead(s.cur) {
		return s.cur, nil
	}
	if s.cur != nil {
		_ = s.cur.Close()
		s.cur = nil
	}
	c, err := s.dial(ctx)
	if err != nil {
		return nil, err
	}
	s.cur = &c
	return s.cur, nil
}

func dead[C any](c *Conn[C]) bool {
	if c.Done == nil {
		return false
	}
	select {
	case <-c.Done:
		return true
	default:
		return false
	}
}

func (s *Session[C]) drop(c *Conn[C]) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cur == c {
		_ = c.Close()
		s.cur = nil
	}
}

// Do runs fn with the connection, dialling when there is none. When fn
// fails because the connection broke, the connection is dropped and, with
// retry set (fn can safely run twice), fn runs once more on a new one.
func (s *Session[C]) Do(ctx context.Context, retry bool, fn func(C) error) error {
	for attempt := 0; ; attempt++ {
		c, err := s.get(ctx)
		if err != nil {
			return err
		}
		err = fn(c.Client)
		if err == nil || !(dead(c) || s.broken(err)) {
			return err
		}
		s.drop(c)
		if !retry || attempt > 0 || ctx.Err() != nil {
			return err
		}
	}
}

// Close closes the connection; the session cannot be used after.
func (s *Session[C]) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.cur == nil {
		return nil
	}
	err := s.cur.Close()
	s.cur = nil
	return err
}

// IsNetError reports failures of the connection itself, as opposed to the
// server refusing a request.
func IsNetError(err error) bool {
	if err == nil {
		return false
	}
	var ne net.Error
	if errors.As(err, &ne) || errors.Is(err, net.ErrClosed) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.ErrClosedPipe) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "connection reset") || strings.Contains(msg, "broken pipe") || strings.Contains(msg, "connection lost")
}
