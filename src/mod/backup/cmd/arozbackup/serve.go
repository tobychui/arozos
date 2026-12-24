package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/webdav"
	"imuslab.com/arozos/mod/backup/repo"
)

// snapshotRefresh is how often the server looks for new snapshots.
const snapshotRefresh = 30 * time.Second

func cmdServe(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", "127.0.0.1:8099", "listen on this `address`")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup serve [options] <location>")
		fmt.Fprintln(stderr, "\nServes the snapshots of a versioned backup read-only, one folder per")
		fmt.Fprintln(stderr, "snapshot, to a web browser and as a WebDAV drive (Windows: Map network")
		fmt.Fprintln(stderr, "drive; macOS: Connect to Server; Linux: davfs2 or the file manager).")
		fmt.Fprintln(stderr, "There is no password: keep the default address, which only this computer")
		fmt.Fprintln(stderr, "can reach, unless the network is trusted.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 {
		fs.Usage()
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	sfs := newSnapshotFS(r)
	if err := sfs.refresh(ctx, true); err != nil {
		return fail(stderr, err)
	}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return fail(stderr, err)
	}
	handler := snapshotHandler(sfs)
	local := false
	if a, ok := ln.Addr().(*net.TCPAddr); ok && a.IP.IsLoopback() {
		handler, local = localOnly(handler), true
	}
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 30 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(sctx)
	}()
	host := ln.Addr().String()
	fmt.Fprintf(stdout, "Serving %s read-only at http://%s/\n", pos[0], host)
	if !local {
		fmt.Fprintln(stdout, "Warning: anyone who can reach this address can read the backup.")
	}
	fmt.Fprintln(stdout, "Press Ctrl+C to stop.")
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fail(stderr, err)
	}
	return exitOK
}

// localOnly refuses requests made to a name of the internet. A web page
// could otherwise point its own name at this computer and read the backup
// through the browser.
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		host := req.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		host = strings.Trim(host, "[]")
		if ip := net.ParseIP(host); !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
			http.Error(w, "Open this page at localhost or 127.0.0.1.", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, req)
	})
}

// snapshotHandler answers browsers with plain pages and WebDAV clients
// with WebDAV.
func snapshotHandler(sfs *snapshotFS) http.Handler {
	dav := &webdav.Handler{FileSystem: sfs, LockSystem: webdav.NewMemLS()}
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		switch req.Method {
		case http.MethodGet, http.MethodHead:
			sfs.serveHTTP(w, req)
		case http.MethodOptions, "PROPFIND", "LOCK", "UNLOCK":
			dav.ServeHTTP(w, req)
		default:
			http.Error(w, "This backup is read-only.", http.StatusForbidden)
		}
	})
}

// snapshotFS shows the snapshots of a repository as folders. It implements
// webdav.FileSystem and refuses every change.
type snapshotFS struct {
	r *repo.Repository

	mu     sync.Mutex
	loaded time.Time
	byName map[string]*repo.Snapshot
	names  []string
}

func newSnapshotFS(r *repo.Repository) *snapshotFS {
	return &snapshotFS{r: r}
}

// snapshotFolder names a snapshot's folder: its local time and id, with no
// characters that file managers refuse.
func snapshotFolder(s *repo.Snapshot) string {
	return s.Time.Local().Format("2006-01-02 15.04.05") + " " + s.ID.Short()
}

func (f *snapshotFS) refresh(ctx context.Context, force bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !force && time.Since(f.loaded) < snapshotRefresh {
		return nil
	}
	if err := f.r.LoadIndex(ctx); err != nil {
		return err
	}
	snaps, err := f.r.Snapshots(ctx)
	if err != nil {
		return err
	}
	f.byName = map[string]*repo.Snapshot{}
	f.names = f.names[:0]
	for _, s := range snaps {
		n := snapshotFolder(s)
		f.byName[n] = s
		f.names = append(f.names, n)
	}
	sort.Strings(f.names)
	f.loaded = time.Now()
	return nil
}

// resolve splits a request path into a snapshot and a path inside it.
func (f *snapshotFS) resolve(ctx context.Context, name string) (*repo.Snapshot, string, error) {
	name = strings.Trim(path.Clean("/"+name), "/")
	if name == "" {
		return nil, "", nil
	}
	top, rest, _ := strings.Cut(name, "/")
	f.refresh(ctx, false)
	f.mu.Lock()
	s := f.byName[top]
	f.mu.Unlock()
	if s == nil {
		return nil, "", os.ErrNotExist
	}
	p, err := repo.CleanPath(rest)
	if err != nil {
		return nil, "", os.ErrNotExist
	}
	return s, p, nil
}

func (f *snapshotFS) Mkdir(context.Context, string, os.FileMode) error { return os.ErrPermission }
func (f *snapshotFS) RemoveAll(context.Context, string) error          { return os.ErrPermission }
func (f *snapshotFS) Rename(context.Context, string, string) error     { return os.ErrPermission }

func (f *snapshotFS) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	s, p, err := f.resolve(ctx, name)
	if err != nil {
		return nil, err
	}
	if s == nil {
		return dirInfoAt("/", time.Time{}), nil
	}
	if p == "" {
		return dirInfoAt(snapshotFolder(s), s.Time), nil
	}
	n, err := f.r.Lookup(ctx, s, p)
	if err != nil {
		return nil, notExist(err)
	}
	return nodeInfo{*n}, nil
}

func (f *snapshotFS) OpenFile(ctx context.Context, name string, flag int, perm os.FileMode) (webdav.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0 {
		return nil, os.ErrPermission
	}
	s, p, err := f.resolve(ctx, name)
	if err != nil {
		return nil, err
	}
	if s == nil {
		f.mu.Lock()
		list := make([]fs.FileInfo, 0, len(f.names))
		for _, n := range f.names {
			list = append(list, dirInfoAt(n, f.byName[n].Time))
		}
		f.mu.Unlock()
		return &dirFile{info: dirInfoAt("/", time.Time{}), list: list}, nil
	}
	var n *repo.Node
	if p == "" {
		root := repo.RootNode(s)
		n = &root
	} else if n, err = f.r.Lookup(ctx, s, p); err != nil {
		return nil, notExist(err)
	}
	switch n.Type {
	case repo.TypeDir:
		nodes, err := f.r.ReadDir(ctx, s, p)
		if err != nil {
			return nil, err
		}
		list := make([]fs.FileInfo, 0, len(nodes))
		for _, c := range nodes {
			if c.Type != repo.TypeSymlink {
				list = append(list, nodeInfo{c})
			}
		}
		info := fs.FileInfo(nodeInfo{*n})
		if p == "" {
			info = dirInfoAt(snapshotFolder(s), s.Time)
		}
		return &dirFile{info: info, list: list}, nil
	case repo.TypeFile:
		fr, err := f.r.OpenFile(context.WithoutCancel(ctx), n)
		if err != nil {
			return nil, err
		}
		return &nodeFile{FileReader: fr, info: nodeInfo{*n}}, nil
	}
	return nil, os.ErrNotExist
}

func notExist(err error) error {
	if errors.Is(err, repo.ErrNotFound) {
		return os.ErrNotExist
	}
	return err
}

// serveHTTP answers a browser: a page for a folder, the bytes for a file.
func (f *snapshotFS) serveHTTP(w http.ResponseWriter, req *http.Request) {
	ctx := req.Context()
	name := req.URL.Path
	file, err := f.OpenFile(ctx, name, os.O_RDONLY, 0)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			http.NotFound(w, req)
		default:
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	defer file.Close()
	info, _ := file.Stat()
	if !info.IsDir() {
		// Files from a backup never run as pages of this server.
		w.Header().Set("Content-Security-Policy", "sandbox")
		http.ServeContent(w, req, info.Name(), info.ModTime(), file)
		return
	}
	if !strings.HasSuffix(name, "/") {
		http.Redirect(w, req, (&url.URL{Path: name + "/"}).String(), http.StatusMovedPermanently)
		return
	}
	list, err := file.Readdir(-1)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	type row struct {
		Name, Href, Size, Time string
		Dir                    bool
	}
	var rows []row
	for _, fi := range list {
		r := row{Name: fi.Name(), Href: (&url.URL{Path: fi.Name()}).String(), Dir: fi.IsDir()}
		if fi.IsDir() {
			r.Href += "/"
			r.Size = "-"
		} else {
			r.Size = formatBytes(fi.Size())
		}
		if !fi.ModTime().IsZero() {
			r.Time = stamp(fi.ModTime())
		}
		rows = append(rows, r)
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	listPage.Execute(w, map[string]any{"Path": name, "Rows": rows, "Up": name != "/"})
}

var listPage = template.Must(template.New("list").Parse(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{.Path}} - arozbackup</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;color:#1f2933;background:#fafbfa}
h1{font-size:18px;font-weight:600;word-break:break-all}
table{border-collapse:collapse;width:100%;max-width:960px}
td,th{padding:6px 10px;text-align:left;border-bottom:1px solid #e4e7e4;font-size:14px}
th{font-weight:500;color:#5f6b66}
td.n{text-align:right;white-space:nowrap;color:#5f6b66}
a{color:#1e7d4f;text-decoration:none}a:hover{text-decoration:underline}
p{color:#5f6b66;font-size:13px}
</style></head><body>
<h1>{{.Path}}</h1>
<p>Read-only view of a versioned backup, served by arozbackup.</p>
<table><tr><th>Name</th><th>Modified</th><th>Size</th></tr>
{{if .Up}}<tr><td><a href="../">..</a></td><td></td><td></td></tr>{{end}}
{{range .Rows}}<tr><td><a href="{{.Href}}">{{.Name}}{{if .Dir}}/{{end}}</a></td><td class="n">{{.Time}}</td><td class="n">{{.Size}}</td></tr>
{{end}}</table></body></html>
`))

// dirInfo describes a made-up folder (the top and the snapshot folders).
type dirInfo string

func (d dirInfo) Name() string       { return path.Base(string(d)) }
func (d dirInfo) Size() int64        { return 0 }
func (d dirInfo) Mode() fs.FileMode  { return fs.ModeDir | 0o555 }
func (d dirInfo) ModTime() time.Time { return time.Time{} }
func (d dirInfo) IsDir() bool        { return true }
func (d dirInfo) Sys() any           { return nil }

// timedDir is a made-up folder with a time.
type timedDir struct {
	dirInfo
	t time.Time
}

func (d timedDir) ModTime() time.Time { return d.t }

func dirInfoAt(name string, t time.Time) fs.FileInfo {
	if t.IsZero() {
		return dirInfo(name)
	}
	return timedDir{dirInfo(name), t}
}

// nodeInfo describes a file or folder of a snapshot.
type nodeInfo struct{ n repo.Node }

func (i nodeInfo) Name() string { return i.n.Name }
func (i nodeInfo) Size() int64  { return i.n.Size }
func (i nodeInfo) Mode() fs.FileMode {
	if i.n.Type == repo.TypeDir {
		return fs.ModeDir | 0o555
	}
	return 0o444
}
func (i nodeInfo) ModTime() time.Time { return i.n.ModTime }
func (i nodeInfo) IsDir() bool        { return i.n.Type == repo.TypeDir }
func (i nodeInfo) Sys() any           { return nil }

// dirFile is an open folder.
type dirFile struct {
	info fs.FileInfo
	list []fs.FileInfo
	pos  int
}

func (d *dirFile) Close() error                   { return nil }
func (d *dirFile) Read([]byte) (int, error)       { return 0, errors.New("is a folder") }
func (d *dirFile) Seek(int64, int) (int64, error) { return 0, errors.New("is a folder") }
func (d *dirFile) Write([]byte) (int, error)      { return 0, os.ErrPermission }
func (d *dirFile) Stat() (fs.FileInfo, error)     { return d.info, nil }
func (d *dirFile) Readdir(count int) ([]fs.FileInfo, error) {
	rest := d.list[d.pos:]
	if count <= 0 {
		d.pos = len(d.list)
		return rest, nil
	}
	if len(rest) == 0 {
		return nil, io.EOF
	}
	if count > len(rest) {
		count = len(rest)
	}
	d.pos += count
	return rest[:count], nil
}

// nodeFile is an open file.
type nodeFile struct {
	*repo.FileReader
	info fs.FileInfo
}

func (f *nodeFile) Write([]byte) (int, error)          { return 0, os.ErrPermission }
func (f *nodeFile) Stat() (fs.FileInfo, error)         { return f.info, nil }
func (f *nodeFile) Readdir(int) ([]fs.FileInfo, error) { return nil, errors.New("not a folder") }
