// Package remote holds what the network backends (sftp, smb, ftp, webdav and
// s3) share: the description of a server (Config), its secrets, how to
// connect (Options), certificate and host key pinning, the location URLs the
// arozbackup command takes, and Tree, which turns a handful of file
// operations of a protocol into a backend.Tree with the same atomic writes,
// name rules and errors as a local folder.
//
// Secrets are kept apart from Config, so a Config can be stored, logged and
// shown, and the secret sealed by the host.
package remote

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Kinds of server.
const (
	SFTP   = "sftp"
	FTP    = "ftp"
	WebDAV = "webdav"
	SMB    = "smb"
	S3     = "s3"
)

// schemes maps every URL scheme to its kind and whether it uses TLS.
var schemes = map[string]struct {
	kind string
	tls  bool
	port int
}{
	"sftp":    {SFTP, false, 22},
	"ftp":     {FTP, false, 21},
	"ftps":    {FTP, true, 21},
	"webdav":  {WebDAV, false, 80},
	"webdavs": {WebDAV, true, 443},
	"smb":     {SMB, false, 445},
	"s3":      {S3, true, 443},
	"s3+http": {S3, false, 80},
}

// ImplicitFTPSPort is the port where FTPS starts with TLS at once instead of
// upgrading the connection (AUTH TLS).
const ImplicitFTPSPort = 990

// Config describes a folder on a server. It holds no secret.
type Config struct {
	// Scheme is one of sftp, ftp, ftps, webdav, webdavs, smb, s3 (HTTPS) and
	// s3+http.
	Scheme string `json:"scheme"`
	Host   string `json:"host"`
	// Port is 0 for the scheme's usual port.
	Port int `json:"port,omitempty"`
	// User is the account name; for S3 the access key id.
	User string `json:"user,omitempty"`
	// Domain is the Windows domain of an SMB account.
	Domain string `json:"domain,omitempty"`
	// Path is the folder: an absolute path ("/srv/backup") or one relative
	// to the account's home folder ("backup") for SFTP and FTP, the path of
	// the collection for WebDAV, "share/folder" for SMB and "bucket/prefix"
	// for S3.
	Path string `json:"path,omitempty"`
	// Region of an S3 bucket; empty is us-east-1.
	Region string `json:"region,omitempty"`
	// HostKey is the SHA-256 fingerprint of the SFTP server's key
	// ("SHA256:..." as ssh-keygen prints it). Connections to a server with
	// another key, or with no key saved, are refused with a HostKeyError.
	HostKey string `json:"hostKey,omitempty"`
	// CertPin is the SHA-256 fingerprint (hex) of a TLS certificate to
	// accept although no trusted authority signed it, as for a NAS with a
	// self-signed certificate. Empty requires a certificate the system
	// trusts.
	CertPin string `json:"certPin,omitempty"`
}

// Secret is what proves who the user is to the server.
type Secret struct {
	// Password of the account; for S3 the secret access key.
	Password string `json:"password,omitempty"`
	// PrivateKey is an SSH private key in PEM or OpenSSH form, and
	// KeyPassphrase the passphrase it is encrypted with.
	PrivateKey    string `json:"privateKey,omitempty"`
	KeyPassphrase string `json:"keyPassphrase,omitempty"`
}

// Empty reports whether the secret holds nothing.
func (s Secret) Empty() bool {
	return s.Password == "" && s.PrivateKey == "" && s.KeyPassphrase == ""
}

// Kind returns the protocol of the config ("" for an unknown scheme).
func (c Config) Kind() string {
	return schemes[c.Scheme].kind
}

// TLS reports whether connections are encrypted with TLS. SFTP and SMB
// encrypt by their own means.
func (c Config) TLS() bool {
	return schemes[c.Scheme].tls
}

// ImplicitTLS reports an FTPS server that expects TLS from the first byte.
func (c Config) ImplicitTLS() bool {
	return c.Scheme == "ftps" && c.Port == ImplicitFTPSPort
}

// Address is the host and port to connect to.
func (c Config) Address() string {
	port := c.Port
	if port == 0 {
		port = schemes[c.Scheme].port
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(port))
}

// Split returns the first element of Path (the SMB share or the S3 bucket)
// and the rest.
func (c Config) Split() (first, rest string) {
	p := strings.Trim(c.Path, "/")
	first, rest, _ = strings.Cut(p, "/")
	return first, strings.Trim(rest, "/")
}

// Validate checks the config's own fields.
func (c Config) Validate() error {
	if _, ok := schemes[c.Scheme]; !ok {
		return fmt.Errorf("unknown kind of server %q", c.Scheme)
	}
	if c.Host == "" {
		return errors.New("give the server's address")
	}
	if strings.ContainsAny(c.Host, " /\\@?#") || strings.ContainsRune(c.Host, 0) {
		return fmt.Errorf("%q is not a server address", c.Host)
	}
	if c.Port < 0 || c.Port > 65535 {
		return fmt.Errorf("port %d is out of range", c.Port)
	}
	if len(c.Path) > 1024 || strings.ContainsRune(c.Path, 0) || strings.Contains(c.Path, "\\") {
		return fmt.Errorf("%q is not a folder path", c.Path)
	}
	for _, elem := range strings.Split(strings.Trim(c.Path, "/"), "/") {
		if elem == ".." {
			return fmt.Errorf("%q is not a folder path", c.Path)
		}
	}
	switch c.Kind() {
	case SMB:
		if share, _ := c.Split(); share == "" {
			return errors.New("give the share name as the first part of the folder (share/folder)")
		}
	case S3:
		if bucket, _ := c.Split(); bucket == "" {
			return errors.New("give the bucket name as the first part of the folder (bucket/prefix)")
		}
	}
	if c.HostKey != "" && !strings.HasPrefix(c.HostKey, "SHA256:") {
		return errors.New("the host key fingerprint must start with SHA256:")
	}
	if c.CertPin != "" && len(normalizePin(c.CertPin)) != 64 {
		return errors.New("the certificate fingerprint must be 64 hexadecimal digits")
	}
	return nil
}

// Options tune how a backend connects.
type Options struct {
	// Dial opens network connections; nil uses a plain net.Dialer. ArozOS
	// passes a dialer that keeps non-admins off the local network.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
	// Timeout bounds connecting and every request that makes no progress;
	// 0 is 30 seconds.
	Timeout time.Duration
	// MaxConns caps the connections of protocols that need one per
	// transfer (FTP); 0 is 4.
	MaxConns int
}

// DialContext opens a connection with the configured dialer.
func (o Options) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, o.ConnectTimeout())
	defer cancel()
	if o.Dial != nil {
		return o.Dial(ctx, network, addr)
	}
	var d net.Dialer
	return d.DialContext(ctx, network, addr)
}

// ConnectTimeout returns Timeout or its default.
func (o Options) ConnectTimeout() time.Duration {
	if o.Timeout > 0 {
		return o.Timeout
	}
	return 30 * time.Second
}

// Conns returns MaxConns or its default.
func (o Options) Conns() int {
	if o.MaxConns > 0 {
		return o.MaxConns
	}
	return 4
}

// --- trust -------------------------------------------------------------------

// HostKeyError is returned when an SFTP server's key is not the one saved
// in Config.HostKey. With Expected empty no key was saved yet: show
// Fingerprint to the user and, once they confirm it, save it.
type HostKeyError struct {
	Algorithm   string
	Fingerprint string
	Expected    string
}

func (e *HostKeyError) Error() string {
	if e.Expected == "" {
		return fmt.Sprintf("the server's host key (%s %s) is not trusted yet", e.Algorithm, e.Fingerprint)
	}
	return fmt.Sprintf("the server's host key changed: it is now %s %s, but %s was saved; if the server was not reinstalled, someone may be listening in", e.Algorithm, e.Fingerprint, e.Expected)
}

// CertificateError is returned when a TLS server's certificate is neither
// trusted by the system nor the one pinned in Config.CertPin.
type CertificateError struct {
	Fingerprint string // SHA-256 of the certificate, hex
	Subject     string
	Pinned      string // the pin that did not match, if any
	Err         error  // why the system does not trust it
}

func (e *CertificateError) Error() string {
	if e.Pinned != "" {
		return fmt.Sprintf("the server's certificate changed: its fingerprint is %s, but %s was saved", e.Fingerprint, e.Pinned)
	}
	return fmt.Sprintf("the server's certificate (%s, fingerprint %s) is not trusted: %v", e.Subject, e.Fingerprint, e.Err)
}

func (e *CertificateError) Unwrap() error { return e.Err }

// CertFingerprint returns the SHA-256 fingerprint of a certificate as
// CertPin expects it.
func CertFingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.Raw)
	return hex.EncodeToString(sum[:])
}

func normalizePin(pin string) string {
	pin = strings.TrimPrefix(strings.TrimSpace(pin), "SHA256:")
	pin = strings.NewReplacer(":", "", " ", "").Replace(pin)
	return strings.ToLower(pin)
}

// TLSConfig returns the TLS settings for the server: certificates the system
// trusts, or exactly the pinned one. A refused certificate gives a
// *CertificateError naming its fingerprint.
func (c Config) TLSConfig() *tls.Config {
	pin := normalizePin(c.CertPin)
	host := c.Host
	return &tls.Config{
		ServerName:         host,
		MinVersion:         tls.VersionTLS12,
		ClientSessionCache: tls.NewLRUClientSessionCache(8),
		// Verification happens in VerifyConnection, so a refusal can say
		// which certificate it was.
		InsecureSkipVerify: true,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errors.New("the server sent no certificate")
			}
			leaf := cs.PeerCertificates[0]
			fp := CertFingerprint(leaf)
			if pin != "" {
				if fp == pin {
					return nil
				}
				return &CertificateError{Fingerprint: fp, Subject: leaf.Subject.String(), Pinned: pin}
			}
			opts := x509.VerifyOptions{DNSName: host, Intermediates: x509.NewCertPool()}
			for _, ic := range cs.PeerCertificates[1:] {
				opts.Intermediates.AddCert(ic)
			}
			if _, err := leaf.Verify(opts); err != nil {
				return &CertificateError{Fingerprint: fp, Subject: leaf.Subject.String(), Err: err}
			}
			return nil
		},
	}
}

// --- URLs --------------------------------------------------------------------

// IsURL reports whether a location is written as a URL rather than a path.
func IsURL(spec string) bool {
	i := strings.Index(spec, "://")
	return i > 0 && !strings.ContainsAny(spec[:i], "/\\")
}

// ParseURL reads a location such as sftp://user@host:22/srv/backup,
// smb://DOMAIN;user@host/share/folder, ftps://user@host/backup,
// webdavs://user@host/remote.php/dav/files/user/backup or
// s3://key@endpoint/bucket/prefix?region=eu-west-1. Passwords in the URL are
// refused: they would end up in the shell history and the process list.
//
// SFTP and FTP paths are absolute; start them with /~/ for the home folder
// (sftp://host/~/backup). Query parameters: hostkey, certpin, region, domain.
func ParseURL(spec string) (Config, error) {
	u, err := url.Parse(spec)
	if err != nil {
		return Config{}, fmt.Errorf("%q is not a valid location: %w", spec, err)
	}
	c := Config{Scheme: strings.ToLower(u.Scheme), Host: u.Hostname()}
	if _, ok := schemes[c.Scheme]; !ok {
		return Config{}, fmt.Errorf("unknown location type %q: use sftp, ftp, ftps, webdav, webdavs, smb, s3 or s3+http", u.Scheme)
	}
	if p := u.Port(); p != "" {
		if c.Port, err = strconv.Atoi(p); err != nil {
			return Config{}, fmt.Errorf("%q is not a port", p)
		}
	}
	if u.User != nil {
		if _, has := u.User.Password(); has {
			return Config{}, errors.New("do not put the password in the location: the command asks for it, or reads AROZBACKUP_TARGET_PASSWORD")
		}
		c.User = u.User.Username()
		if c.Kind() == SMB {
			if d, user, ok := strings.Cut(c.User, ";"); ok {
				c.Domain, c.User = d, user
			}
		}
	}
	p := u.Path
	switch c.Kind() {
	case SFTP, FTP:
		if rest, ok := strings.CutPrefix(p, "/~"); ok && (rest == "" || rest[0] == '/') {
			p = strings.TrimPrefix(rest, "/")
		}
	case SMB, S3:
		p = strings.Trim(p, "/")
	}
	c.Path = strings.TrimSuffix(p, "/")
	if c.Path == "" && strings.HasPrefix(p, "/") {
		c.Path = "/"
	}
	q := u.Query()
	c.HostKey = q.Get("hostkey")
	c.CertPin = q.Get("certpin")
	c.Region = q.Get("region")
	if d := q.Get("domain"); d != "" {
		c.Domain = d
	}
	if err := c.Validate(); err != nil {
		return Config{}, err
	}
	return c, nil
}

// URL writes the config as a location URL, without any secret.
func (c Config) URL() string {
	u := url.URL{Scheme: c.Scheme, Host: c.Host}
	if c.Port != 0 {
		u.Host = net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
	}
	if c.User != "" {
		name := c.User
		if c.Domain != "" {
			name = c.Domain + ";" + name
		}
		u.User = url.User(name)
	}
	p := c.Path
	home := c.Kind() == SFTP || c.Kind() == FTP
	switch {
	case p == "" && home:
		p = "/~"
	case p == "" || p == "/":
		p = "/"
	case home && !strings.HasPrefix(p, "/"):
		p = "/~/" + p
	case !strings.HasPrefix(p, "/"):
		p = "/" + p
	}
	u.Path = p
	q := url.Values{}
	if c.HostKey != "" {
		q.Set("hostkey", c.HostKey)
	}
	if c.CertPin != "" {
		q.Set("certpin", c.CertPin)
	}
	if c.Region != "" {
		q.Set("region", c.Region)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// Join adds a slash-separated relative path to a folder path.
func Join(dir, name string) string {
	switch {
	case name == "":
		return dir
	case dir == "" || dir == ".":
		return name
	case strings.HasSuffix(dir, "/"):
		return dir + name
	}
	return dir + "/" + name
}
