// Package ldapserver is a small LDAPv3 server for a directory that is read
// only over LDAP. What the directory holds and who may sign in comes from a
// Backend; the package itself knows nothing about ArozOS.
//
// It answers bind (name and password), search with every filter of RFC 4511,
// paged results, compare, StartTLS, "who am I" and the password modify
// operation. Everything else is refused.
package ldapserver

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"
)

// Result codes of RFC 4511 that a Backend may answer with
const (
	CodeSuccess                      = 0
	CodeOperationsError              = 1
	CodeProtocolError                = 2
	CodeTimeLimitExceeded            = 3
	CodeSizeLimitExceeded            = 4
	CodeCompareFalse                 = 5
	CodeCompareTrue                  = 6
	CodeAuthMethodNotSupported       = 7
	CodeUnavailableCriticalExtension = 12
	CodeConfidentialityRequired      = 13
	CodeNoSuchAttribute              = 16
	CodeNoSuchObject                 = 32
	CodeInvalidDNSyntax              = 34
	CodeInvalidCredentials           = 49
	CodeInsufficientAccess           = 50
	CodeBusy                         = 51
	CodeUnavailable                  = 52
	CodeUnwillingToPerform           = 53
	CodeOther                        = 80
)

// Error is an answer other than success. Its message is sent to the client.
type Error struct {
	Code    int
	Message string
}

func (e *Error) Error() string { return fmt.Sprintf("LDAP result %d: %s", e.Code, e.Message) }

// Errorf makes an Error
func Errorf(code int, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Client is the other end of a connection
type Client struct {
	IP     string
	Secure bool //Over TLS, or from this computer

	//Session is who was signed in on this connection when it asked to sign
	//in again, or nil. Only Bind gets it.
	Session Identity
}

// Identity is somebody who signed in
type Identity interface {
	//AuthzID is the answer to "who am I", such as dn:uid=alice,...
	AuthzID() string
}

// Backend is the directory behind the server. Its methods are called from
// many goroutines. An error that is not an *Error is logged and sent to the
// client as a plain "internal error".
type Backend interface {
	//Bind checks a name and password; the password is never empty
	Bind(client Client, name DN, password string) (Identity, error)
	//Tree returns what somebody may read. who is nil when nobody signed in.
	//It is asked again for every search, so a closed account is noticed.
	Tree(who Identity) (*Tree, error)
	//ChangePassword sets a new password. target is nil for who's own.
	ChangePassword(client Client, who Identity, target DN, oldPassword, newPassword string) error
	//Delete removes an entry
	Delete(client Client, who Identity, name DN) error
}

// Config sets up a Server
type Config struct {
	Backend Backend
	BaseDN  string      //Announced to clients as the naming context
	TLS     *tls.Config //Needed for StartTLS and for implicit TLS
	//AllowPlain lets clients send passwords over an unprotected connection
	AllowPlain bool
	//AllowIP decides who may connect, everybody when nil
	AllowIP func(ip string) bool
	//Log receives errors of the server and the backend, may be nil
	Log func(message string, err error)
}

const (
	maxConnections      = 512
	maxConnectionsPerIP = 64

	//Largest message before and after signing in
	smallMessage = 16 << 10
	largeMessage = 256 << 10
)

// Waiting times, shortened by tests
var (
	handshakeTimeout = 15 * time.Second
	anonymousTimeout = 30 * time.Second
	idleTimeout      = 15 * time.Minute
	writeTimeout     = 30 * time.Second
	searchTimeout    = 15 * time.Second
)

// ErrServerClosed is returned by Serve after Close
var ErrServerClosed = errors.New("ldapserver: server closed")

// Server answers LDAP clients on any number of listeners
type Server struct {
	config Config

	mu        sync.Mutex
	closed    bool
	listeners map[net.Listener]bool
	conns     map[*conn]bool
	perIP     map[string]int
	running   sync.WaitGroup
}

// New prepares a server. Call Serve for each listener.
func New(config Config) *Server {
	return &Server{
		config:    config,
		listeners: map[net.Listener]bool{},
		conns:     map[*conn]bool{},
		perIP:     map[string]int{},
	}
}

func (s *Server) log(message string, err error) {
	if s.config.Log != nil {
		s.config.Log(message, err)
	}
}

// Serve accepts connections until the listener or the server is closed. With
// implicitTLS every connection starts with a TLS handshake (LDAPS).
func (s *Server) Serve(listener net.Listener, implicitTLS bool) error {
	if implicitTLS && s.config.TLS == nil {
		return errors.New("ldapserver: LDAPS needs a certificate")
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		listener.Close()
		return ErrServerClosed
	}
	s.listeners[listener] = true
	s.mu.Unlock()

	wait := 5 * time.Millisecond
	for {
		raw, err := listener.Accept()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed {
				return ErrServerClosed
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			//Out of file handles, for example: try again a little later
			s.log("could not accept a connection", err)
			time.Sleep(wait)
			if wait < time.Second {
				wait *= 2
			}
			continue
		}
		wait = 5 * time.Millisecond
		c := s.admit(raw)
		if c == nil {
			raw.Close()
			continue
		}
		go c.serve(implicitTLS)
	}
}

// admit registers a new connection, or returns nil when it is not welcome
func (s *Server) admit(raw net.Conn) *conn {
	ip := remoteIP(raw)
	if s.config.AllowIP != nil && !s.config.AllowIP(ip) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.conns) >= maxConnections || s.perIP[ip] >= maxConnectionsPerIP {
		return nil
	}
	c := newConn(s, raw, ip)
	s.conns[c] = true
	s.perIP[ip]++
	s.running.Add(1)
	return c
}

func (s *Server) forget(c *conn) {
	s.mu.Lock()
	delete(s.conns, c)
	if s.perIP[c.ip]--; s.perIP[c.ip] <= 0 {
		delete(s.perIP, c.ip)
	}
	s.mu.Unlock()
	s.running.Done()
}

// Disconnect closes the connections of everybody match returns true for,
// such as an account whose password changed
func (s *Server) Disconnect(match func(who Identity) bool) {
	s.mu.Lock()
	conns := make([]*conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()
	for _, c := range conns {
		if who := c.identity(); who != nil && match(who) {
			c.close()
		}
	}
}

// Close stops every listener and connection and waits for them to end
func (s *Server) Close() error {
	s.mu.Lock()
	s.closed = true
	for listener := range s.listeners {
		listener.Close()
	}
	for c := range s.conns {
		c.close()
	}
	s.mu.Unlock()
	s.running.Wait()
	return nil
}

func remoteIP(c net.Conn) string {
	host, _, err := net.SplitHostPort(c.RemoteAddr().String())
	if err != nil {
		return c.RemoteAddr().String()
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	return host
}

// isLocal reports a connection from this computer, which nobody on the
// network can listen to. A variable so that tests can be strangers.
var isLocal = func(ip string) bool {
	parsed := net.ParseIP(ip)
	return parsed != nil && parsed.IsLoopback()
}
