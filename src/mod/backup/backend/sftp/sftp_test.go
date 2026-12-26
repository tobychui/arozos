package sftp

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/backendtest"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

const (
	testUser     = "backup"
	testPassword = "correct horse"
)

// server is an SSH server with an SFTP subsystem over a temporary folder.
type server struct {
	addr     string
	hostKey  string // fingerprint
	root     *os.Root
	clientPK ssh.PublicKey
	noPosix  bool

	mu    sync.Mutex
	conns []net.Conn
}

func startServer(t *testing.T, noPosix bool) *server {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	s := &server{root: root, hostKey: ssh.FingerprintSHA256(hostSigner.PublicKey()), noPosix: noPosix}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pw []byte) (*ssh.Permissions, error) {
			if c.User() == testUser && string(pw) == testPassword {
				return nil, nil
			}
			return nil, errors.New("denied")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if s.clientPK != nil && c.User() == testUser && string(key.Marshal()) == string(s.clientPK.Marshal()) {
				return nil, nil
			}
			return nil, errors.New("denied")
		},
	}
	cfg.AddHostKey(hostSigner)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.addr = ln.Addr().String()
	t.Cleanup(func() {
		ln.Close()
		s.dropAll()
	})
	go func() {
		for {
			nc, err := ln.Accept()
			if err != nil {
				return
			}
			s.mu.Lock()
			s.conns = append(s.conns, nc)
			s.mu.Unlock()
			go s.serve(nc, cfg)
		}
	}()
	return s
}

// dropAll cuts every connection, as a restarting NAS would.
func (s *server) dropAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.conns {
		c.Close()
	}
	s.conns = nil
}

func (s *server) serve(nc net.Conn, cfg *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(nc, cfg)
	if err != nil {
		nc.Close()
		return
	}
	go ssh.DiscardRequests(reqs)
	for nch := range chans {
		if nch.ChannelType() != "session" {
			nch.Reject(ssh.UnknownChannelType, "no")
			continue
		}
		ch, requests, err := nch.Accept()
		if err != nil {
			continue
		}
		go func() {
			for req := range requests {
				ok := req.Type == "subsystem" && len(req.Payload) > 4 && string(req.Payload[4:]) == "sftp"
				req.Reply(ok, nil)
				if ok {
					h := &handler{root: s.root}
					var hs sftp.Handlers
					if s.noPosix {
						cmd := plainCmd{h}
						hs = sftp.Handlers{FileGet: h, FilePut: h, FileCmd: cmd, FileList: h}
					} else {
						hs = sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h, FileList: h}
					}
					go func() {
						srv := sftp.NewRequestServer(ch, hs)
						srv.Serve()
						srv.Close()
					}()
				}
			}
		}()
	}
}

// handler serves an os.Root; paths arrive absolute ("/a/b").
type handler struct{ root *os.Root }

func rel(p string) string {
	p = strings.TrimPrefix(path.Clean("/"+p), "/")
	if p == "" {
		return "."
	}
	return p
}

func (h *handler) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	return h.root.Open(rel(r.Filepath))
}

func (h *handler) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	flags := os.O_WRONLY
	pf := r.Pflags()
	if pf.Creat {
		flags |= os.O_CREATE
	}
	if pf.Excl {
		flags |= os.O_EXCL
	}
	if pf.Trunc {
		flags |= os.O_TRUNC
	}
	return h.root.OpenFile(rel(r.Filepath), flags, 0o600)
}

func (h *handler) Filecmd(r *sftp.Request) error {
	p := rel(r.Filepath)
	switch r.Method {
	case "Setstat":
		if r.AttrFlags().Acmodtime {
			a := r.Attributes()
			return h.root.Chtimes(p, time.Unix(int64(a.Atime), 0), time.Unix(int64(a.Mtime), 0))
		}
		return nil
	case "Rename":
		// SFTP v3: renaming onto an existing file fails.
		if _, err := h.root.Lstat(rel(r.Target)); err == nil {
			return os.ErrExist
		}
		return h.root.Rename(p, rel(r.Target))
	case "Rmdir":
		fi, err := h.root.Lstat(p)
		if err != nil {
			return err
		}
		if !fi.IsDir() {
			return errors.New("not a directory")
		}
		return h.root.Remove(p)
	case "Remove":
		fi, err := h.root.Lstat(p)
		if err != nil {
			return err
		}
		if fi.IsDir() {
			return errors.New("is a directory")
		}
		return h.root.Remove(p)
	case "Mkdir":
		return h.root.Mkdir(p, 0o700)
	}
	return fmt.Errorf("unsupported %s", r.Method)
}

func (h *handler) PosixRename(r *sftp.Request) error {
	return h.root.Rename(rel(r.Filepath), rel(r.Target))
}

// plainCmd hides PosixRename. The request server still lists the
// extension and then refuses to replace, as some real servers do.
type plainCmd struct{ h *handler }

func (c plainCmd) Filecmd(r *sftp.Request) error { return c.h.Filecmd(r) }

type lister []os.FileInfo

func (l lister) ListAt(out []os.FileInfo, off int64) (int, error) {
	if off >= int64(len(l)) {
		return 0, io.EOF
	}
	n := copy(out, l[off:])
	if off+int64(n) >= int64(len(l)) {
		return n, io.EOF
	}
	return n, nil
}

func (h *handler) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	p := rel(r.Filepath)
	switch r.Method {
	case "List":
		f, err := h.root.Open(p)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		entries, err := f.ReadDir(-1)
		if err != nil {
			return nil, err
		}
		var out lister
		for _, e := range entries {
			if fi, err := e.Info(); err == nil {
				out = append(out, fi)
			}
		}
		return out, nil
	case "Stat", "Lstat":
		fi, err := h.root.Lstat(p)
		if err != nil {
			return nil, err
		}
		return lister{fi}, nil
	}
	return nil, fmt.Errorf("unsupported %s", r.Method)
}

func (s *server) config(dir string) remote.Config {
	host, port, _ := net.SplitHostPort(s.addr)
	var c remote.Config
	c.Scheme, c.Host, c.User, c.Path, c.HostKey = "sftp", host, testUser, dir, s.hostKey
	fmt.Sscan(port, &c.Port)
	return c
}

func openTree(t *testing.T, s *server, dir string, sec remote.Secret) *remote.Tree {
	t.Helper()
	tree, err := Open(context.Background(), s.config(dir), sec, remote.Options{Timeout: 10 * time.Second})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { tree.Close() })
	if err := tree.EnsureRoot(context.Background(), true); err != nil {
		t.Fatalf("EnsureRoot: %v", err)
	}
	return tree
}

func TestConformance(t *testing.T) {
	for _, noPosix := range []bool{false, true} {
		name := "PosixRename"
		if noPosix {
			name = "PosixRenameRefused"
		}
		t.Run(name, func(t *testing.T) {
			backendtest.RunTree(t, func(t *testing.T) backend.Tree {
				return openTree(t, startServer(t, noPosix), "/backups/laptop", remote.Secret{Password: testPassword})
			})
		})
	}
}

func TestHostKey(t *testing.T) {
	s := startServer(t, false)
	ctx := context.Background()
	cfg := s.config("/b")
	cfg.HostKey = ""
	_, err := Open(ctx, cfg, remote.Secret{Password: testPassword}, remote.Options{})
	var hk *remote.HostKeyError
	if !errors.As(err, &hk) || hk.Fingerprint != s.hostKey || hk.Expected != "" || hk.Algorithm != "ssh-ed25519" {
		t.Fatalf("unknown key: %v, want a HostKeyError with %s", err, s.hostKey)
	}
	alg, fp, err := HostKey(ctx, cfg, remote.Options{})
	if err != nil || fp != s.hostKey || alg != "ssh-ed25519" {
		t.Fatalf("HostKey = %s %s, %v", alg, fp, err)
	}
	cfg.HostKey = "SHA256:somethingelse"
	_, err = Open(ctx, cfg, remote.Secret{Password: testPassword}, remote.Options{})
	if !errors.As(err, &hk) || hk.Expected != "SHA256:somethingelse" {
		t.Fatalf("changed key: %v, want a HostKeyError naming the saved key", err)
	}
}

func TestAuth(t *testing.T) {
	s := startServer(t, false)
	ctx := context.Background()
	if _, err := Open(ctx, s.config("/b"), remote.Secret{Password: "wrong"}, remote.Options{}); !errors.Is(err, remote.ErrAuth) {
		t.Fatalf("wrong password: %v, want ErrAuth", err)
	}
	if _, err := Open(ctx, s.config("/b"), remote.Secret{}, remote.Options{}); err == nil {
		t.Fatalf("no secret accepted")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(priv, "")
	if err != nil {
		t.Fatal(err)
	}
	s.clientPK, _ = ssh.NewPublicKey(pub)
	tree := openTree(t, s, "/b", remote.Secret{PrivateKey: string(pem.EncodeToMemory(block))})
	if err := tree.Put(ctx, "k", strings.NewReader("key"), 3); err != nil {
		t.Fatalf("Put with key login: %v", err)
	}
	if _, err := Open(ctx, s.config("/b"), remote.Secret{PrivateKey: "not a key"}, remote.Options{}); err == nil {
		t.Fatalf("a broken key was accepted")
	}
}

// A dropped connection is dialled again for the next request.
func TestReconnect(t *testing.T) {
	s := startServer(t, false)
	ctx := context.Background()
	tree := openTree(t, s, "/b", remote.Secret{Password: testPassword})
	if err := tree.Put(ctx, "one", strings.NewReader("1"), 1); err != nil {
		t.Fatal(err)
	}
	s.dropAll()
	deadline := time.Now().Add(10 * time.Second)
	for {
		info, err := tree.Stat(ctx, "one")
		if err == nil && info.Size == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Stat after the server dropped the connection: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err := tree.Put(ctx, "two", strings.NewReader("22"), 2); err != nil {
		t.Fatalf("Put after reconnecting: %v", err)
	}
}

func TestDialerIsUsed(t *testing.T) {
	s := startServer(t, false)
	refused := errors.New("refused by policy")
	opts := remote.Options{Dial: func(ctx context.Context, network, addr string) (net.Conn, error) {
		return nil, refused
	}}
	if _, err := Open(context.Background(), s.config("/b"), remote.Secret{Password: testPassword}, opts); !errors.Is(err, refused) {
		t.Fatalf("Open = %v, want the dialer's error", err)
	}
}

func TestMissingRoot(t *testing.T) {
	s := startServer(t, false)
	tree, err := Open(context.Background(), s.config("/nothing/here"), remote.Secret{Password: testPassword}, remote.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	if err := tree.EnsureRoot(context.Background(), false); err == nil {
		t.Fatalf("EnsureRoot of a missing folder succeeded")
	}
	if _, err := tree.Stat(context.Background(), "x"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Stat in a missing folder = %v", err)
	}
}
