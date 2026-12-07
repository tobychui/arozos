package downloader

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

/*
	SFTP downloads

	One SSH connection, resumed by seeking to the bytes already on disk.
	Host keys are trusted on first use: the key a server shows the first
	time is kept in known_hosts.json, and a different key later is refused,
	since it can mean someone is in the middle.
*/

// knownHosts keeps the SSH host keys seen so far, "host:port" -> key.
type knownHosts struct {
	mu   sync.Mutex
	path string
	keys map[string]string
}

func newKnownHosts(p string) *knownHosts {
	k := &knownHosts{path: p, keys: map[string]string{}}
	if data, err := os.ReadFile(p); err == nil {
		json.Unmarshal(data, &k.keys)
	}
	return k
}

// callback checks a server's key against the one seen before.
func (k *knownHosts) callback(hostport string) ssh.HostKeyCallback {
	return func(_ string, _ net.Addr, key ssh.PublicKey) error {
		line := key.Type() + " " + base64.StdEncoding.EncodeToString(key.Marshal())
		k.mu.Lock()
		defer k.mu.Unlock()
		if known, ok := k.keys[hostport]; ok {
			if known != line {
				return permanent("The SSH key of " + hostport + " changed (now " + ssh.FingerprintSHA256(key) +
					"). If the server was reinstalled, an administrator must remove it from known_hosts.json in the downloader's system folder.")
			}
			return nil
		}
		k.keys[hostport] = line
		data, err := json.MarshalIndent(k.keys, "", "  ")
		if err == nil {
			writeFileAtomic(k.path, data)
		}
		return nil
	}
}

// sftpSession is an open SFTP connection.
type sftpSession struct {
	ssh  *ssh.Client
	sftp *sftp.Client
}

func (s *sftpSession) Close() {
	s.sftp.Close()
	s.ssh.Close()
}

// dialSFTP connects, logs in and returns the session and the remote path.
func (m *Manager) dialSFTP(ctx context.Context, t *Task, allowPrivate bool) (*sftpSession, string, error) {
	u, err := url.Parse(t.URL)
	if err != nil {
		return nil, "", permanent("This is not a valid link")
	}
	port := u.Port()
	if port == "" {
		port = "22"
	}
	hostport := net.JoinHostPort(u.Hostname(), port)
	user, pass := "", ""
	if u.User != nil {
		user = u.User.Username()
		pass, _ = u.User.Password()
	}
	if t.Username != "" {
		user, pass = t.Username, t.Password
	}
	if user == "" {
		return nil, "", permanent("SFTP needs a user name: add it to the link (sftp://user@host/file) or fill in the login")
	}
	p := u.Path
	if p == "" || strings.HasSuffix(p, "/") {
		return nil, "", permanent("This SFTP link points at a folder, not a file")
	}
	cfg := &ssh.ClientConfig{
		User: user,
		Auth: []ssh.AuthMethod{
			ssh.Password(pass),
			ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = pass
				}
				return answers, nil
			}),
		},
		HostKeyCallback: m.hosts.callback(hostport),
		Timeout:         30 * time.Second,
	}
	conn, err := newDialer(allowPrivate)(ctx, "tcp", hostport)
	if err != nil {
		return nil, "", err
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	sc, chans, reqs, err := ssh.NewClientConn(conn, hostport, cfg)
	stop()
	if err != nil {
		conn.Close()
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		if isPermanent(err) {
			return nil, "", err
		}
		if strings.Contains(err.Error(), "unable to authenticate") {
			return nil, "", permanent("The SFTP server refused the login")
		}
		return nil, "", err
	}
	client := ssh.NewClient(sc, chans, reqs)
	sc2, err := sftp.NewClient(client)
	if err != nil {
		client.Close()
		return nil, "", err
	}
	return &sftpSession{ssh: client, sftp: sc2}, p, nil
}

func (m *Manager) runSFTP(ctx context.Context, j *job) error {
	t := j.snapshot()
	j.rs.setPhase(PhaseConnecting)
	sess, p, err := m.dialSFTP(ctx, &t, j.allowPrivate)
	if err != nil {
		return err
	}
	defer sess.Close()

	rf, err := sess.sftp.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return permanent("The SFTP server cannot find " + p)
		}
		if errors.Is(err, os.ErrPermission) {
			return permanent("The SFTP server does not allow reading " + p)
		}
		return err
	}
	defer rf.Close()
	info, err := rf.Stat()
	if err != nil {
		return err
	}
	if info.IsDir() {
		return permanent("This SFTP link points at a folder, not a file")
	}
	size := info.Size()
	if t.Name == "" || !t.NameFixed && t.Size < 0 && t.Done == 0 {
		want := sanitizeName(path.Base(p))
		if want != t.Name {
			t.Name = m.reserveName(j.id, t.Owner, t.Folder, j.folder, want, t.Conflict)
		}
	}
	name := t.Name
	sameFile := t.Size == size
	j.update(func(t *Task) {
		t.Name = name
		t.Size = size
		t.Resumable = true
	})
	j.rs.size.Store(size)
	partial, err := j.partialPath(name)
	if err != nil {
		return err
	}
	offset := int64(0)
	if t.Done > 0 && sameFile {
		if existing := fileSize(partial); existing > 0 {
			offset = existing
			if offset > t.Done {
				offset = t.Done
			}
		}
	}
	if offset == 0 && !j.folder.HaveSpace(size) {
		return permanent("There is not enough space in your storage quota for this file")
	}
	f, err := openPartial(partial, offset == 0, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := rf.Seek(offset, io.SeekStart); err != nil {
		return err
	}
	j.rs.done.Store(offset)
	j.rs.setPhase(PhaseDownloading)
	j.rs.setConns(1)
	//Large reads let the SFTP client keep several requests in flight
	pos, err := j.streamCopy(ctx, rf, func() { sess.ssh.Close() }, f, offset, 1<<20)
	j.rs.setConns(0)
	done := pos
	j.update(func(t *Task) { t.Done = done })
	if err != nil {
		return err
	}
	if pos != size {
		return errors.New("The SFTP transfer ended early")
	}
	f.Truncate(pos)
	if err := f.Sync(); err != nil {
		return err
	}
	f.Close()
	if err := j.verify(partial); err != nil {
		return err
	}
	return j.place(partial)
}
