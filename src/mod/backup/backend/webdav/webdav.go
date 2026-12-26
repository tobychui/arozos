// Package webdav is the backend for a folder on a WebDAV server, such as
// Nextcloud, ownCloud, a NAS or another ArozOS.
//
// WebDAV has no standard way to set a file's modification time, so a
// WebDAV folder holds versioned backups; mirrors, which compare times, are
// refused with remote.ErrNoModTime. Files are uploaded under a temporary
// name and moved into place with MOVE, which replaces in one step.
package webdav

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend/remote"
)

// maxPropfind bounds the reply to one folder listing.
const maxPropfind = 128 << 20

// Open serves the collection cfg.Path of the server, which must exist (see
// remote.Tree.EnsureRoot). It checks the account with one request.
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (*remote.Tree, error) {
	if cfg.Kind() != remote.WebDAV {
		return nil, fmt.Errorf("webdav: not a WebDAV location: %s", cfg.Scheme)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	scheme := "http"
	if cfg.TLS() {
		scheme = "https"
	}
	tr := &http.Transport{
		DialContext:           opts.DialContext,
		TLSClientConfig:       cfg.TLSConfig(),
		TLSHandshakeTimeout:   opts.ConnectTimeout(),
		ResponseHeaderTimeout: 5 * time.Minute, // a slow server may take long to store a big upload
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   8,
		ForceAttemptHTTP2:     true,
	}
	f := &fsys{
		base:   url.URL{Scheme: scheme, Host: cfg.Address()},
		user:   cfg.User,
		pass:   sec.Password,
		client: &http.Client{Transport: tr, CheckRedirect: noRedirect},
		tr:     tr,
	}
	root := "/" + strings.Trim(cfg.Path, "/")
	// Any answer but a refusal proves the address and the account.
	if _, err := f.Stat(ctx, root); err != nil && !errors.Is(err, fs.ErrNotExist) {
		f.Close()
		return nil, err
	}
	return remote.NewTree(f, root, remote.Features{AtomicReplace: true, RangeRead: true}), nil
}

// noRedirect: following a redirect would send the password to wherever
// the server points.
func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

type fsys struct {
	base   url.URL
	user   string
	pass   string
	client *http.Client
	tr     *http.Transport
}

var _ remote.FS = (*fsys)(nil)

func (f *fsys) url(p string) string {
	u := f.base
	u.Path = p
	return u.String()
}

func (f *fsys) do(ctx context.Context, method, p string, body io.Reader, size int64, hdr map[string]string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, f.url(p), body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.ContentLength = size
		if size == 0 {
			req.Body = http.NoBody
		}
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	if f.user != "" {
		req.SetBasicAuth(f.user, f.pass)
	}
	resp, err := f.client.Do(req)
	if err != nil {
		var ce *remote.CertificateError
		if errors.As(err, &ce) {
			return nil, ce
		}
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		drain(resp)
		return nil, remote.ErrAuth
	}
	return resp, nil
}

func drain(resp *http.Response) {
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
}

// statusErr turns an unexpected answer into an error; 404 and 409 (a
// missing parent) are fs.ErrNotExist, 405 and 412 fs.ErrExist.
func statusErr(op, p string, resp *http.Response) error {
	drain(resp)
	switch resp.StatusCode {
	case http.StatusNotFound, http.StatusConflict, http.StatusGone:
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrNotExist}
	case http.StatusMethodNotAllowed, http.StatusPreconditionFailed:
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrExist}
	case http.StatusForbidden:
		return &fs.PathError{Op: op, Path: p, Err: fs.ErrPermission}
	case http.StatusInsufficientStorage:
		return &fs.PathError{Op: op, Path: p, Err: errors.New("the server is out of space")}
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return &fs.PathError{Op: op, Path: p, Err: fmt.Errorf("the server redirects to %s; give that address instead", resp.Header.Get("Location"))}
	}
	return &fs.PathError{Op: op, Path: p, Err: fmt.Errorf("the server answered %s", resp.Status)}
}

const propfindBody = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`

type multistatus struct {
	Responses []struct {
		Href     string `xml:"href"`
		Propstat []struct {
			Status string `xml:"status"`
			Prop   struct {
				ResourceType struct {
					Collection *struct{} `xml:"collection"`
				} `xml:"resourcetype"`
				Length   string `xml:"getcontentlength"`
				Modified string `xml:"getlastmodified"`
			} `xml:"prop"`
		} `xml:"propstat"`
	} `xml:"response"`
}

type entry struct {
	path string
	info remote.FileInfo
}

func (f *fsys) propfind(ctx context.Context, p, depth string) ([]entry, error) {
	resp, err := f.do(ctx, "PROPFIND", p, strings.NewReader(propfindBody), int64(len(propfindBody)), map[string]string{
		"Depth":        depth,
		"Content-Type": "application/xml; charset=utf-8",
	})
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusMultiStatus {
		return nil, statusErr("propfind", p, resp)
	}
	defer resp.Body.Close()
	var ms multistatus
	if err := xml.NewDecoder(io.LimitReader(resp.Body, maxPropfind)).Decode(&ms); err != nil {
		return nil, fmt.Errorf("propfind %s: the server's answer cannot be read: %w", p, err)
	}
	out := make([]entry, 0, len(ms.Responses))
	for _, r := range ms.Responses {
		u, err := url.Parse(strings.TrimSpace(r.Href))
		if err != nil {
			continue
		}
		e := entry{path: strings.TrimSuffix(u.Path, "/")}
		e.info.Name = path.Base(e.path)
		ok := false
		for _, ps := range r.Propstat {
			if !strings.Contains(ps.Status, " 200") {
				continue
			}
			ok = true
			pr := ps.Prop
			if pr.ResourceType.Collection != nil {
				e.info.IsDir = true
			}
			if pr.Length != "" {
				e.info.Size, _ = strconv.ParseInt(strings.TrimSpace(pr.Length), 10, 64)
			}
			if pr.Modified != "" {
				if t, err := http.ParseTime(strings.TrimSpace(pr.Modified)); err == nil {
					e.info.ModTime = t
				}
			}
		}
		if ok {
			if e.info.IsDir {
				e.info.Size = 0
			}
			out = append(out, e)
		}
	}
	return out, nil
}

func samePath(a, b string) bool {
	return strings.TrimSuffix(a, "/") == strings.TrimSuffix(b, "/")
}

func (f *fsys) Stat(ctx context.Context, p string) (remote.FileInfo, error) {
	list, err := f.propfind(ctx, p, "0")
	if err != nil {
		return remote.FileInfo{}, err
	}
	for _, e := range list {
		if samePath(e.path, p) {
			return e.info, nil
		}
	}
	if len(list) == 1 {
		return list[0].info, nil
	}
	return remote.FileInfo{}, fmt.Errorf("propfind %s: the server described something else", p)
}

func (f *fsys) ReadDir(ctx context.Context, p string) ([]remote.FileInfo, error) {
	list, err := f.propfind(ctx, p, "1")
	if err != nil {
		return nil, err
	}
	out := make([]remote.FileInfo, 0, len(list))
	for _, e := range list {
		if samePath(e.path, p) {
			if !e.info.IsDir {
				return nil, fmt.Errorf("%s is not a folder", p)
			}
			continue
		}
		if !samePath(path.Dir(e.path), p) {
			continue // not a direct child; some servers add extras
		}
		out = append(out, e.info)
	}
	return out, nil
}

type limited struct {
	io.Reader
	c io.Closer
}

func (l limited) Close() error { return l.c.Close() }

func (f *fsys) Open(ctx context.Context, p string, off, n int64) (io.ReadCloser, error) {
	resp, err := f.do(ctx, http.MethodGet, p, nil, 0, map[string]string{
		"Range": fmt.Sprintf("bytes=%d-%d", off, off+n-1),
	})
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusPartialContent:
		return limited{Reader: io.LimitReader(resp.Body, n), c: resp.Body}, nil
	case http.StatusOK:
		// The server ignores ranges: skip to the start.
		if _, err := io.CopyN(io.Discard, resp.Body, off); err != nil {
			resp.Body.Close()
			return nil, err
		}
		return limited{Reader: io.LimitReader(resp.Body, n), c: resp.Body}, nil
	}
	return nil, statusErr("get", p, resp)
}

func (f *fsys) Create(ctx context.Context, p string, r io.Reader, size int64) error {
	resp, err := f.do(ctx, http.MethodPut, p, r, size, map[string]string{"Content-Type": "application/octet-stream"})
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		drain(resp)
		return nil
	}
	return statusErr("put", p, resp)
}

func (f *fsys) simple(ctx context.Context, op, method, p string, hdr map[string]string, ok ...int) error {
	resp, err := f.do(ctx, method, p, nil, 0, hdr)
	if err != nil {
		return err
	}
	for _, code := range ok {
		if resp.StatusCode == code {
			drain(resp)
			return nil
		}
	}
	return statusErr(op, p, resp)
}

func (f *fsys) Mkdir(ctx context.Context, p string) error {
	return f.simple(ctx, "mkcol", "MKCOL", p, nil, http.StatusCreated, http.StatusOK)
}

func (f *fsys) Remove(ctx context.Context, p string) error {
	return f.simple(ctx, "delete", http.MethodDelete, p, nil, http.StatusOK, http.StatusNoContent, http.StatusAccepted)
}

func (f *fsys) RemoveDir(ctx context.Context, p string) error {
	return f.Remove(ctx, p)
}

func (f *fsys) Rename(ctx context.Context, from, to string, replace bool) error {
	overwrite := "F"
	if replace {
		overwrite = "T"
	}
	return f.simple(ctx, "move", "MOVE", from, map[string]string{
		"Destination": f.url(to),
		"Overwrite":   overwrite,
	}, http.StatusCreated, http.StatusNoContent, http.StatusOK)
}

func (f *fsys) SetModTime(context.Context, string, time.Time) error {
	return remote.ErrNoModTime
}

func (f *fsys) Close() error {
	f.tr.CloseIdleConnections()
	return nil
}
