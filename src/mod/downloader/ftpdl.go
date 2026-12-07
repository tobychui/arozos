package downloader

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/jlaffaye/ftp"
	"imuslab.com/arozos/mod/netguard"
)

/*
	FTP and FTPS downloads

	One connection, resumed with REST (RetrFrom) at the bytes already on
	disk. ftps:// is implicit TLS on port 990; ftp:// is plain FTP on 21.
	Control and data connections both go through the network guard.
*/

// ftpTarget splits an ftp link into address, login and path.
func ftpTarget(t *Task) (addr, host, user, pass, p string, secure bool, err error) {
	u, err := url.Parse(t.URL)
	if err != nil {
		return "", "", "", "", "", false, permanent("This is not a valid link")
	}
	secure = strings.EqualFold(u.Scheme, "ftps")
	host = u.Hostname()
	port := u.Port()
	if port == "" {
		port = "21"
		if secure {
			port = "990"
		}
	}
	user, pass = "anonymous", "anonymous@"
	if u.User != nil {
		user = u.User.Username()
		if pw, ok := u.User.Password(); ok {
			pass = pw
		}
	}
	if t.Username != "" {
		user = t.Username
		pass = t.Password
	}
	p = u.Path
	if p == "" || strings.HasSuffix(p, "/") {
		return "", "", "", "", "", false, permanent("This FTP link points at a folder, not a file")
	}
	return net.JoinHostPort(host, port), host, user, pass, p, secure, nil
}

// dialFTP connects and logs in.
func dialFTP(ctx context.Context, t *Task, allowPrivate bool) (*ftp.ServerConn, string, error) {
	addr, host, user, pass, p, secure, err := ftpTarget(t)
	if err != nil {
		return nil, "", err
	}
	dial := newDialer(allowPrivate)
	opts := []ftp.DialOption{
		ftp.DialWithContext(ctx),
		ftp.DialWithTimeout(30 * time.Second),
		ftp.DialWithDialFunc(func(network, address string) (net.Conn, error) {
			return dial(ctx, network, address)
		}),
	}
	if secure {
		opts = append(opts, ftp.DialWithTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}))
	}
	c, err := ftp.Dial(addr, opts...)
	if err != nil {
		var be *netguard.BlockedAddressError
		if errors.As(err, &be) {
			return nil, "", be
		}
		return nil, "", err
	}
	if err := c.Login(user, pass); err != nil {
		c.Quit()
		return nil, "", permanent("The FTP server refused the login: " + err.Error())
	}
	return c, p, nil
}

func (m *Manager) runFTP(ctx context.Context, j *job) error {
	t := j.snapshot()
	j.rs.setPhase(PhaseConnecting)
	c, p, err := dialFTP(ctx, &t, j.allowPrivate)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	defer c.Quit()

	size, err := c.FileSize(p)
	if err != nil {
		size = -1
	}
	if t.Name == "" || !t.NameFixed && t.Size < 0 && t.Done == 0 {
		want := sanitizeName(path.Base(p))
		if want != t.Name {
			t.Name = m.reserveName(j.id, t.Owner, t.Folder, j.folder, want, t.Conflict)
		}
	}
	name := t.Name
	j.update(func(t *Task) {
		t.Name = name
		t.Size = size
		t.Resumable = size > 0
	})
	j.rs.size.Store(size)
	partial, err := j.partialPath(name)
	if err != nil {
		return err
	}

	offset := int64(0)
	if t.Done > 0 && size > 0 && t.Size == size {
		if existing := fileSize(partial); existing > 0 {
			offset = existing
			if offset > t.Done {
				offset = t.Done
			}
		}
	}
	if offset == 0 && size > 0 && !j.folder.HaveSpace(size) {
		return permanent("There is not enough space in your storage quota for this file")
	}
	f, err := openPartial(partial, offset == 0, 0)
	if err != nil {
		return err
	}
	defer f.Close()

	resp, err := c.RetrFrom(p, uint64(offset))
	if err != nil && offset > 0 {
		//The server does not resume: start over
		offset = 0
		f.Truncate(0)
		resp, err = c.RetrFrom(p, 0)
	}
	if err != nil {
		if strings.HasPrefix(err.Error(), "550") {
			return permanent("The FTP server cannot find this file: " + err.Error())
		}
		return err
	}
	j.rs.done.Store(offset)
	j.rs.setPhase(PhaseDownloading)
	j.rs.setConns(1)
	pos, err := j.streamCopy(ctx, resp, func() { resp.Close() }, f, offset, 0)
	j.rs.setConns(0)
	resp.Close()
	done := pos
	j.update(func(t *Task) { t.Done = done })
	if err != nil {
		return err
	}
	if size >= 0 && pos != size {
		return errors.New("The FTP transfer ended early")
	}
	f.Truncate(pos)
	if err := f.Sync(); err != nil {
		return err
	}
	f.Close()
	if size < 0 {
		j.rs.size.Store(pos)
		j.update(func(t *Task) { t.Size = pos })
	}
	if err := j.verify(partial); err != nil {
		return err
	}
	return j.place(partial)
}
