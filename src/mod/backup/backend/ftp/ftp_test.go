package ftp

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"

	ftpserver "github.com/fclairamb/ftpserverlib"
	"github.com/spf13/afero"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

const (
	testUser     = "backup"
	testPassword = "correct horse"
)

type serverOptions struct {
	noMLST bool
	noMFMT bool
	tls    ftpserver.TLSRequirement
	cert   *tls.Certificate
}

// driver serves an in-memory folder.
type driver struct {
	fs   afero.Fs
	opts serverOptions
}

func (d *driver) GetSettings() (*ftpserver.Settings, error) {
	return &ftpserver.Settings{
		ListenAddr:  "127.0.0.1:0",
		PublicHost:  "127.0.0.1",
		DisableMLST: d.opts.noMLST,
		DisableMLSD: d.opts.noMLST,
		DisableMFMT: d.opts.noMFMT,
		TLSRequired: d.opts.tls,
	}, nil
}
func (d *driver) ClientConnected(ftpserver.ClientContext) (string, error) { return "test", nil }
func (d *driver) ClientDisconnected(ftpserver.ClientContext)              {}
func (d *driver) AuthUser(_ ftpserver.ClientContext, user, pass string) (ftpserver.ClientDriver, error) {
	if user == testUser && pass == testPassword {
		return d.fs, nil
	}
	return nil, errors.New("denied")
}
func (d *driver) GetTLSConfig() (*tls.Config, error) {
	if d.opts.cert == nil {
		return nil, errors.New("no tls")
	}
	return &tls.Config{Certificates: []tls.Certificate{*d.opts.cert}}, nil
}

func startServer(t *testing.T, opts serverOptions) remote.Config {
	t.Helper()
	mem := afero.NewMemMapFs()
	srv := ftpserver.NewFtpServer(&driver{fs: mem, opts: opts})
	if err := srv.Listen(); err != nil {
		t.Fatal(err)
	}
	go srv.Serve()
	t.Cleanup(func() { srv.Stop() })
	host, port, _ := net.SplitHostPort(srv.Addr())
	c := remote.Config{Scheme: "ftp", Host: host, User: testUser, Path: "/backups/laptop"}
	if opts.cert != nil {
		c.Scheme = "ftps"
	}
	fmt.Sscan(port, &c.Port)
	return c
}

func openTree(t *testing.T, cfg remote.Config) *remote.Tree {
	t.Helper()
	tree, err := Open(context.Background(), cfg, remote.Secret{Password: testPassword}, remote.Options{Timeout: 10 * time.Second})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { tree.Close() })
	if err := tree.EnsureRoot(context.Background(), true); err != nil {
		t.Fatalf("EnsureRoot: %v", err)
	}
	return tree
}

func selfSigned(t *testing.T) (*tls.Certificate, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "nas.local"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}, remote.CertFingerprint(leaf)
}

func TestConformance(t *testing.T) {
	tests := []struct {
		name string
		opts serverOptions
	}{
		{"MLST", serverOptions{}},
		{"ListOnly", serverOptions{noMLST: true}},
		{"NoMFMT", serverOptions{noMFMT: true}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			backendtest.RunTree(t, func(t *testing.T) backend.Tree {
				return openTree(t, startServer(t, tt.opts))
			})
		})
	}
}

// FTPS: the control connection is upgraded with AUTH TLS and every data
// connection is encrypted too (the server insists on both).
func TestExplicitTLS(t *testing.T) {
	cert, fp := selfSigned(t)
	cfg := startServer(t, serverOptions{tls: ftpserver.MandatoryEncryption, cert: cert})

	_, err := Open(context.Background(), cfg, remote.Secret{Password: testPassword}, remote.Options{})
	var ce *remote.CertificateError
	if !errors.As(err, &ce) || ce.Fingerprint != fp {
		t.Fatalf("self-signed certificate: %v, want a CertificateError with %s", err, fp)
	}

	cfg.CertPin = fp
	tree := openTree(t, cfg)
	ctx := context.Background()
	data := strings.Repeat("encrypted ", 5000)
	if err := tree.Put(ctx, "secret", strings.NewReader(data), int64(len(data))); err != nil {
		t.Fatalf("Put over FTPS: %v", err)
	}
	rc, err := tree.Get(ctx, "secret", 10, 20)
	if err != nil {
		t.Fatalf("Get over FTPS: %v", err)
	}
	buf := make([]byte, 64)
	n, _ := rc.Read(buf)
	rc.Close()
	if string(buf[:n]) != data[10:30] {
		t.Fatalf("Get = %q", buf[:n])
	}
	list, err := tree.ReadDir(ctx, "")
	if err != nil || len(list) != 1 {
		t.Fatalf("ReadDir over FTPS = %+v, %v", list, err)
	}
}

// Servers that cannot set times, or list old files by the day, keep no
// usable times: they hold versioned backups, not mirrors.
func TestTimesNeedMFMTAndMLSD(t *testing.T) {
	tests := []struct {
		name string
		opts serverOptions
		want time.Duration
	}{
		{"Both", serverOptions{}, time.Second},
		{"NoMFMT", serverOptions{noMFMT: true}, 0},
		{"NoMLSD", serverOptions{noMLST: true}, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tree := openTree(t, startServer(t, tt.opts))
			if p := tree.Capabilities().ModTimePrecision; p != tt.want {
				t.Fatalf("precision = %v, want %v", p, tt.want)
			}
			if tt.want != 0 {
				return
			}
			ctx := context.Background()
			if err := tree.Put(ctx, "f", strings.NewReader("x"), 1); err != nil {
				t.Fatal(err)
			}
			if err := tree.SetModTime(ctx, "f", time.Now()); !errors.Is(err, remote.ErrNoModTime) {
				t.Fatalf("SetModTime = %v, want ErrNoModTime", err)
			}
		})
	}
}

func TestLogin(t *testing.T) {
	cfg := startServer(t, serverOptions{})
	if _, err := Open(context.Background(), cfg, remote.Secret{Password: "wrong"}, remote.Options{}); !errors.Is(err, remote.ErrAuth) {
		t.Fatalf("wrong password: %v, want ErrAuth", err)
	}
}

// Reading part of a file leaves the pool usable.
func TestPartialReads(t *testing.T) {
	tree := openTree(t, startServer(t, serverOptions{}))
	ctx := context.Background()
	data := strings.Repeat("0123456789", 100000)
	if err := tree.Put(ctx, "big", strings.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		rc, err := tree.Get(ctx, "big", int64(i*1000), 5)
		if err != nil {
			t.Fatalf("Get %d: %v", i, err)
		}
		buf := make([]byte, 5)
		if _, err := rc.Read(buf); err != nil || string(buf) != data[i*1000:i*1000+5] {
			t.Fatalf("read %d = %q, %v", i, buf, err)
		}
		rc.Close()
	}
	if err := tree.Put(ctx, "after", strings.NewReader("ok"), 2); err != nil {
		t.Fatalf("Put after partial reads: %v", err)
	}
}
