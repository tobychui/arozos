package sftpfs

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"net"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// handles counts the files a client opened on the server and closed again.
type handles struct {
	files          sftp.Handlers
	opened, closed atomic.Int64
}

type countedWriter struct {
	io.WriterAt
	h *handles
}

func (w countedWriter) Close() error { w.h.closed.Add(1); return nil }

type countedReader struct {
	io.ReaderAt
	h *handles
}

func (r countedReader) Close() error { r.h.closed.Add(1); return nil }

func (h *handles) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	w, err := h.files.FilePut.Filewrite(r)
	if err != nil {
		return nil, err
	}
	h.opened.Add(1)
	return countedWriter{w, h}, nil
}

func (h *handles) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	f, err := h.files.FileGet.Fileread(r)
	if err != nil {
		return nil, err
	}
	h.opened.Add(1)
	return countedReader{f, h}, nil
}

// mountTestServer starts an SFTP server that keeps its files in memory and
// returns the drive that mounted it.
func mountTestServer(t *testing.T) (SFTPFileSystemAbstraction, *handles) {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{PasswordCallback: func(ssh.ConnMetadata, []byte) (*ssh.Permissions, error) { return nil, nil }}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	h := &handles{files: sftp.InMemHandler()}
	served := sftp.Handlers{FileGet: h, FilePut: h, FileCmd: h.files.FileCmd, FileList: h.files.FileList}
	go func() {
		nc, err := ln.Accept()
		if err != nil {
			return
		}
		_, chans, reqs, err := ssh.NewServerConn(nc, cfg)
		if err != nil {
			return
		}
		go ssh.DiscardRequests(reqs)
		for nch := range chans {
			ch, requests, err := nch.Accept()
			if err != nil {
				continue
			}
			go func() {
				for req := range requests {
					ok := req.Type == "subsystem"
					req.Reply(ok, nil)
					if ok {
						go sftp.NewRequestServer(ch, served).Serve()
					}
				}
			}()
		}
	}()
	fsa, err := NewSFTPFileSystemAbstraction("nas", "public", "127.0.0.1", ln.Addr().(*net.TCPAddr).Port, "/", "tester", "test")
	if err != nil {
		t.Fatal(err)
	}
	return fsa, h
}

func TestFilesAreClosed(t *testing.T) {
	fsa, h := mountTestServer(t)
	for i := 0; i < 5; i++ {
		body := bytes.Repeat([]byte{byte(i)}, 100000*i+3)
		if err := fsa.WriteStream("/stream.bin", bytes.NewReader(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := fsa.WriteFile("/whole.bin", body, 0o644); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"/stream.bin", "/whole.bin"} {
			if got, err := fsa.ReadFile(name); err != nil || !bytes.Equal(got, body) {
				t.Errorf("%s: read %d of %d bytes (%v)", name, len(got), len(body), err)
			}
		}
	}
	if opened, closed := h.opened.Load(), h.closed.Load(); opened != 20 || closed != opened {
		t.Errorf("%d files opened, %d closed", opened, closed)
	}
}

// Writing replaces the file, also when the new version is shorter.
func TestWriteReplaces(t *testing.T) {
	fsa, _ := mountTestServer(t)
	for name, write := range map[string]func(string, string) error{
		"stream": func(p, s string) error { return fsa.WriteStream(p, strings.NewReader(s), 0o644) },
		"whole":  func(p, s string) error { return fsa.WriteFile(p, []byte(s), 0o644) },
	} {
		for _, body := range []string{"a much longer first version", "short", ""} {
			if err := write("/"+name, body); err != nil {
				t.Fatal(err)
			}
			if got, err := fsa.ReadFile("/" + name); err != nil || string(got) != body {
				t.Errorf("%s: %q was written, %q is there (%v)", name, body, got, err)
			}
		}
	}
}

func TestStatMissing(t *testing.T) {
	fsa, _ := mountTestServer(t)
	if _, err := fsa.Stat("/none.txt"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Stat = %v", err)
	}
}
