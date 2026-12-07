// Package utp stands in for github.com/anacrolix/go-libutp in ArozOS.
//
// The real package wraps libutp, a C++ library, through cgo. The torrent
// client of the Web Downloader (anacrolix/torrent, through
// github.com/anacrolix/go-utp) compiles it whenever cgo is on, which needs a
// C++ compiler and breaks the link on some Windows toolchains. ArozOS uses the
// pure Go uTP implementation in every build instead: mod/downloader sets
// go-utp's Default to PureGo, and go.mod points go-libutp here, so no C++ is
// compiled whether cgo is on or off.
//
// This package has the names go-utp uses and nothing behind them: making a
// socket always fails with ErrNotBuilt.
package utp

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"time"
)

// ErrNotBuilt is returned by everything that would need libutp.
var ErrNotBuilt = errors.New("libutp is not part of ArozOS: use the pure Go uTP of github.com/anacrolix/go-utp/purego")

// Option is a libutp socket option.
type Option int

// The options go-utp sets.
const (
	LogNormal Option = iota + 1
	LogMtu
	LogDebug
	SendBuffer
	RecvBuffer
	TargetDelay
)

// FirewallCallback reports whether an incoming connection should be ignored.
type FirewallCallback func(net.Addr) bool

// NewSocketOpt configures a Socket as it is created.
type NewSocketOpt func(s *Socket)

// WithLogger is accepted and ignored.
func WithLogger(l *slog.Logger) NewSocketOpt {
	return func(*Socket) {}
}

// NewSocket always fails.
func NewSocket(network, addr string, opts ...NewSocketOpt) (*Socket, error) {
	return nil, ErrNotBuilt
}

// NewSocketFromPacketConn always fails. It closes pc, which the caller
// handed over.
func NewSocketFromPacketConn(pc net.PacketConn, opts ...NewSocketOpt) (*Socket, error) {
	if pc != nil {
		pc.Close()
	}
	return nil, ErrNotBuilt
}

// Socket is never made: its methods only exist so go-utp compiles.
type Socket struct{}

func (s *Socket) Accept() (net.Conn, error) { return nil, ErrNotBuilt }
func (s *Socket) Addr() net.Addr            { return nil }
func (s *Socket) Close() error              { return ErrNotBuilt }
func (s *Socket) Dial(addr string) (net.Conn, error) {
	return nil, ErrNotBuilt
}
func (s *Socket) DialTimeout(addr string, timeout time.Duration) (net.Conn, error) {
	return nil, ErrNotBuilt
}
func (s *Socket) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return nil, ErrNotBuilt
}
func (s *Socket) LocalAddr() net.Addr { return nil }
func (s *Socket) ReadFrom(b []byte) (int, net.Addr, error) {
	return 0, nil, ErrNotBuilt
}
func (s *Socket) WriteTo(b []byte, addr net.Addr) (int, error) {
	return 0, ErrNotBuilt
}
func (s *Socket) SetDeadline(t time.Time) error          { return ErrNotBuilt }
func (s *Socket) SetReadDeadline(t time.Time) error      { return ErrNotBuilt }
func (s *Socket) SetWriteDeadline(t time.Time) error     { return ErrNotBuilt }
func (s *Socket) ReadBufferLen() int                     { return 0 }
func (s *Socket) WriteBufferLen() int                    { return 0 }
func (s *Socket) SetWriteBufferLen(n int)                {}
func (s *Socket) SetOption(opt Option, val int) int      { return 0 }
func (s *Socket) SetFirewallCallback(f FirewallCallback) {}
func (s *Socket) SetSyncFirewallCallback(f FirewallCallback) {
}
