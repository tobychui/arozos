package snapshotfs

/*
	snapshots:/ file system abstraction

	Presents the snapshots of a user's versioned backups (Backup Center) as
	one read only drive, so Photo, Movie, PDF Viewer and the File Manager can
	open a backed up file where it is, before restoring it:

		snapshots:/<backup>/<YYYY-MM-DD HH.MM.SS>/<the files as they were>

	The drive stores nothing itself. Its root lists the user's versioned
	backups, as reported by a Resolver (normally the backup manager), the
	next level their snapshots, and everything below is read from the
	backup through the read API of mod/backup/repo.

	Real paths work as on share:/ (see sharefs): relative paths that never
	exist on the host, carrying the username signed with a key made at
	startup, and resolved again on every call:

		snapshots:/Photos/2026-12-14 03.00.00/trip/a.jpg  (as alice)
		  ->  snapshotfs/<tag>-alice/Photos/2026-12-14 03.00.00/trip/a.jpg

	Listing a backup's snapshots reads every snapshot object, so the list is
	kept for a short time per backup.
*/

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/filesystem/arozfs"
)

// First segment of every real path on this drive
const realPrefix = "snapshotfs"

// Length of the hex tag in front of the username in a real path
const userTagLength = 24

// SnapshotTimeFormat names the folder of a snapshot, in the server's time.
const SnapshotTimeFormat = "2006-01-02 15.04.05"

// listTTL is how long a backup's list of snapshots is used before it is
// read again.
const listTTL = 20 * time.Second

// opTimeout bounds one call on the drive.
const opTimeout = 2 * time.Minute

// maxThumbnailSource is the largest file staged to render a thumbnail.
const maxThumbnailSource = 256 << 20

var pathKey = newPathKey()

func newPathKey() []byte {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		key = []byte(fmt.Sprintf("snapshotfs-%d", time.Now().UnixNano()))
	}
	return key
}

var (
	errReadOnly  = errors.New("backed up files are read only; restore them to change them")
	errUserMatch = errors.New("path belongs to another user")
	errNotFile   = errors.New("not a file")
	errNotDir    = errors.New("not a folder")
)

// Job is a versioned backup a user may browse.
type Job struct {
	ID   string
	Name string
}

// Resolver supplies each user's versioned backups.
type Resolver interface {
	// Jobs lists the versioned backups of a user.
	Jobs(username string) []Job
	// Repository opens a backup's repository. release is called when the
	// drive is done with it, which for an open file is when it is closed.
	Repository(ctx context.Context, jobID string) (*repo.Repository, func(), error)
}

// Options are the optional parts of the drive.
type Options struct {
	// Thumbnail renders the thumbnail of a file the host can open by its OS
	// path (metadata.RenderLocalFile). Without it there are no thumbnails.
	Thumbnail func(osPath string) ([]byte, error)
	// BufferDir is where files are staged to render thumbnails. Defaults
	// to the system temp folder.
	BufferDir string
	// Now is the clock; tests set it.
	Now func() time.Time
}

// SnapshotFileSystem is the abstraction.
type SnapshotFileSystem struct {
	UUID     string
	resolver Resolver
	options  Options

	mu    sync.Mutex
	lists map[string]*snapList // by job id
}

type snapList struct {
	r     *repo.Repository // the repository the list came from
	at    time.Time
	snaps []*repo.Snapshot // oldest first
	names []string         // folder names, in the same order
}

// New creates the drive.
func New(uuid string, resolver Resolver, options Options) *SnapshotFileSystem {
	if options.Now == nil {
		options.Now = time.Now
	}
	return &SnapshotFileSystem{UUID: uuid, resolver: resolver, options: options, lists: map[string]*snapList{}}
}

// Forget drops what the drive keeps about a backup, after its snapshots
// changed.
func (s *SnapshotFileSystem) Forget(jobID string) {
	s.mu.Lock()
	delete(s.lists, jobID)
	s.mu.Unlock()
}

/*
	Path resolution
*/

func validUsername(username string) bool {
	return username != "" && username != "." && username != ".." &&
		!strings.ContainsAny(username, "/\\")
}

func userSegment(username string) string {
	mac := hmac.New(sha256.New, pathKey)
	mac.Write([]byte(username))
	return hex.EncodeToString(mac.Sum(nil))[:userTagLength] + "-" + username
}

func parseUserSegment(segment string) (string, bool) {
	if len(segment) <= userTagLength+1 || segment[userTagLength] != '-' {
		return "", false
	}
	username := segment[userTagLength+1:]
	if !validUsername(username) || !hmac.Equal([]byte(userSegment(username)), []byte(segment)) {
		return "", false
	}
	return username, true
}

// realPath builds the real path of a virtual sub path ("/Photos/...").
func realPath(username string, sub string) string {
	clean := path.Clean("/" + sub)
	if clean == "/" {
		return realPrefix + "/" + userSegment(username)
	}
	return realPrefix + "/" + userSegment(username) + clean
}

// parsed is a real path split into its parts.
type parsed struct {
	username string
	job      string // backup name, "" at the root
	snap     string // snapshot folder name, "" at a backup
	sub      string // path inside the snapshot, "" at its top
}

func parseRealPath(rpath string) (parsed, error) {
	p := path.Clean(arozfs.ToSlash(strings.TrimSpace(rpath)))
	if !strings.HasPrefix(p, realPrefix+"/") {
		return parsed{}, arozfs.ErrRpathResolveFailed
	}
	seg := strings.SplitN(strings.TrimPrefix(p, realPrefix+"/"), "/", 4)
	username, ok := parseUserSegment(seg[0])
	if !ok {
		return parsed{}, arozfs.ErrRpathResolveFailed
	}
	out := parsed{username: username}
	if len(seg) > 1 {
		out.job = seg[1]
	}
	if len(seg) > 2 {
		out.snap = seg[2]
	}
	if len(seg) > 3 {
		out.sub = seg[3]
	}
	return out, nil
}

// jobName is the folder name of a backup: its name made a valid path
// segment, unique among the user's backups.
func jobNames(jobs []Job) []string {
	names := make([]string, len(jobs))
	used := map[string]bool{}
	for i, j := range jobs {
		base := strings.TrimSpace(strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(j.Name))
		if base == "" || base == "." || base == ".." {
			base = j.ID
		}
		name := base
		for n := 2; used[strings.ToLower(name)]; n++ {
			name = fmt.Sprintf("%s (%d)", base, n)
		}
		used[strings.ToLower(name)] = true
		names[i] = name
	}
	return names
}

// location is a real path resolved against the user's backups right now.
type location struct {
	username string
	job      *Job
	jobName  string
	list     *snapList
	snap     *repo.Snapshot // nil at a backup's folder
	snapName string
	sub      string

	r       *repo.Repository
	release func()
}

func (l *location) close() {
	if l != nil && l.release != nil {
		l.release()
		l.release = nil
	}
}

func (l *location) isRoot() bool { return l.job == nil }
func (l *location) isJob() bool  { return l.job != nil && l.snap == nil }

// resolve checks a real path against the user's backups. Below the root it
// opens the backup; the caller must close the location.
func (s *SnapshotFileSystem) resolve(ctx context.Context, rpath string) (*location, error) {
	p, err := parseRealPath(rpath)
	if err != nil {
		return nil, err
	}
	loc := &location{username: p.username}
	if p.job == "" {
		return loc, nil
	}
	jobs := s.jobs(p.username)
	for i, name := range jobNames(jobs) {
		if name == p.job {
			loc.job, loc.jobName = &jobs[i], name
			break
		}
	}
	if loc.job == nil {
		return nil, os.ErrNotExist
	}
	loc.r, loc.release, err = s.resolver.Repository(ctx, loc.job.ID)
	if err != nil {
		return nil, err
	}
	loc.list, err = s.snapshots(ctx, loc.job.ID, loc.r)
	if err != nil {
		loc.close()
		return nil, err
	}
	if p.snap == "" {
		return loc, nil
	}
	for i, name := range loc.list.names {
		if name == p.snap {
			loc.snap, loc.snapName = loc.list.snaps[i], name
			break
		}
	}
	if loc.snap == nil {
		loc.close()
		return nil, os.ErrNotExist
	}
	if loc.sub, err = repo.CleanPath(p.sub); err != nil {
		loc.close()
		return nil, os.ErrNotExist
	}
	return loc, nil
}

func (s *SnapshotFileSystem) jobs(username string) []Job {
	if s.resolver == nil || !validUsername(username) {
		return nil
	}
	return s.resolver.Jobs(username)
}

// snapshots returns a backup's snapshots, read again when the kept list is
// old or came from another open repository.
func (s *SnapshotFileSystem) snapshots(ctx context.Context, jobID string, r *repo.Repository) (*snapList, error) {
	now := s.options.Now()
	s.mu.Lock()
	l := s.lists[jobID]
	s.mu.Unlock()
	if l != nil && l.r == r && now.Sub(l.at) < listTTL && !now.Before(l.at) {
		return l, nil
	}
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		return nil, err
	}
	l = &snapList{r: r, at: now, snaps: snaps, names: make([]string, len(snaps))}
	used := map[string]bool{}
	for i, sn := range snaps {
		name := sn.Time.Local().Format(SnapshotTimeFormat)
		if used[name] {
			name += " " + sn.ID.String()[:8]
		}
		used[name] = true
		l.names[i] = name
	}
	s.mu.Lock()
	s.lists[jobID] = l
	s.mu.Unlock()
	return l, nil
}

// node returns the node a location names, for one inside a snapshot.
func (l *location) node(ctx context.Context) (*repo.Node, error) {
	n, err := l.r.Lookup(ctx, l.snap, l.sub)
	if err != nil {
		if errors.Is(err, repo.ErrNotFound) {
			return nil, os.ErrNotExist
		}
		return nil, err
	}
	if n.Type == repo.TypeSymlink || n.Type == "" {
		return nil, os.ErrNotExist
	}
	return n, nil
}

// info describes what a location names.
func (l *location) info(ctx context.Context) (os.FileInfo, error) {
	switch {
	case l.isRoot():
		return dirInfo{name: "snapshots", mtime: time.Now()}, nil
	case l.isJob():
		mt := time.Time{}
		if n := len(l.list.snaps); n > 0 {
			mt = l.list.snaps[n-1].Time
		}
		return dirInfo{name: l.jobName, mtime: mt}, nil
	case l.sub == "":
		return dirInfo{name: l.snapName, mtime: l.snap.Time}, nil
	}
	n, err := l.node(ctx)
	if err != nil {
		return nil, err
	}
	return nodeInfo{n: *n}, nil
}

func opContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), opTimeout)
}

/*
	os.FileInfo and fs.DirEntry
*/

type dirInfo struct {
	name  string
	mtime time.Time
}

func (d dirInfo) Name() string       { return d.name }
func (d dirInfo) Size() int64        { return 0 }
func (d dirInfo) Mode() os.FileMode  { return os.ModeDir | 0555 }
func (d dirInfo) ModTime() time.Time { return d.mtime }
func (d dirInfo) IsDir() bool        { return true }
func (d dirInfo) Sys() interface{}   { return nil }

type nodeInfo struct{ n repo.Node }

func (i nodeInfo) Name() string { return i.n.Name }
func (i nodeInfo) Size() int64 {
	if i.n.Type == repo.TypeDir {
		return 0
	}
	return i.n.Size
}
func (i nodeInfo) Mode() os.FileMode {
	if i.n.Type == repo.TypeDir {
		return os.ModeDir | 0555
	}
	return 0444
}
func (i nodeInfo) ModTime() time.Time { return i.n.ModTime }
func (i nodeInfo) IsDir() bool        { return i.n.Type == repo.TypeDir }
func (i nodeInfo) Sys() interface{}   { return nil }

type dirEntry struct{ info os.FileInfo }

func (d dirEntry) Name() string               { return d.info.Name() }
func (d dirEntry) IsDir() bool                { return d.info.IsDir() }
func (d dirEntry) Type() fs.FileMode          { return d.info.Mode().Type() }
func (d dirEntry) Info() (fs.FileInfo, error) { return d.info, nil }

/*
	FileSystemAbstraction: writes. Nothing can be written; the handler is
	mounted read only as well, which callers check first.
*/

func (s *SnapshotFileSystem) Chmod(string, os.FileMode) error            { return errReadOnly }
func (s *SnapshotFileSystem) Chown(string, int, int) error               { return errReadOnly }
func (s *SnapshotFileSystem) Chtimes(string, time.Time, time.Time) error { return errReadOnly }
func (s *SnapshotFileSystem) Create(string) (arozfs.File, error)         { return nil, errReadOnly }
func (s *SnapshotFileSystem) Mkdir(string, os.FileMode) error            { return errReadOnly }
func (s *SnapshotFileSystem) MkdirAll(string, os.FileMode) error         { return errReadOnly }
func (s *SnapshotFileSystem) Remove(string) error                        { return errReadOnly }
func (s *SnapshotFileSystem) RemoveAll(string) error                     { return errReadOnly }
func (s *SnapshotFileSystem) Rename(string, string) error                { return errReadOnly }
func (s *SnapshotFileSystem) WriteFile(string, []byte, os.FileMode) error {
	return errReadOnly
}
func (s *SnapshotFileSystem) WriteStream(string, io.Reader, os.FileMode) error {
	return errReadOnly
}

func (s *SnapshotFileSystem) Name() string     { return "snapshots" }
func (s *SnapshotFileSystem) Close() error     { return nil }
func (s *SnapshotFileSystem) Heartbeat() error { return nil }

/*
	FileSystemAbstraction: reads
*/

func (s *SnapshotFileSystem) VirtualPathToRealPath(subpath string, username string) (string, error) {
	if !validUsername(username) {
		return "", arozfs.ErrVpathResolveFailed
	}
	subpath = arozfs.ToSlash(strings.TrimSpace(subpath))
	subpath = strings.TrimPrefix(subpath, s.UUID+":")
	return realPath(username, subpath), nil
}

func (s *SnapshotFileSystem) RealPathToVirtualPath(rpath string, username string) (string, error) {
	p, err := parseRealPath(rpath)
	if err != nil {
		return "", err
	}
	if p.username != username {
		return "", errUserMatch
	}
	out := s.UUID + ":/"
	for _, e := range []string{p.job, p.snap, p.sub} {
		if e == "" {
			break
		}
		if !strings.HasSuffix(out, "/") {
			out += "/"
		}
		out += e
	}
	return out, nil
}

func (s *SnapshotFileSystem) Stat(rpath string) (os.FileInfo, error) {
	ctx, cancel := opContext()
	defer cancel()
	loc, err := s.resolve(ctx, rpath)
	if err != nil {
		return nil, err
	}
	defer loc.close()
	return loc.info(ctx)
}

func (s *SnapshotFileSystem) FileExists(rpath string) bool {
	_, err := s.Stat(rpath)
	return err == nil
}

func (s *SnapshotFileSystem) IsDir(rpath string) bool {
	info, err := s.Stat(rpath)
	return err == nil && info.IsDir()
}

func (s *SnapshotFileSystem) GetFileSize(rpath string) int64 {
	info, err := s.Stat(rpath)
	if err != nil {
		return 0
	}
	return info.Size()
}

func (s *SnapshotFileSystem) GetModTime(rpath string) (int64, error) {
	info, err := s.Stat(rpath)
	if err != nil {
		return 0, err
	}
	return info.ModTime().Unix(), nil
}

func (s *SnapshotFileSystem) ReadDir(rpath string) ([]fs.DirEntry, error) {
	ctx, cancel := opContext()
	defer cancel()
	loc, err := s.resolve(ctx, rpath)
	if err != nil {
		return nil, err
	}
	defer loc.close()
	return s.readDir(ctx, loc)
}

func (s *SnapshotFileSystem) readDir(ctx context.Context, loc *location) ([]fs.DirEntry, error) {
	entries := []fs.DirEntry{}
	switch {
	case loc.isRoot():
		// Listing the root opens no backup: a disk that is not plugged in
		// must not make it fail or wait.
		for _, name := range jobNames(s.jobs(loc.username)) {
			entries = append(entries, dirEntry{dirInfo{name: name}})
		}
		return entries, nil
	case loc.isJob():
		for i := len(loc.list.snaps) - 1; i >= 0; i-- {
			entries = append(entries, dirEntry{dirInfo{name: loc.list.names[i], mtime: loc.list.snaps[i].Time}})
		}
		return entries, nil
	}
	n, err := loc.node(ctx)
	if err != nil {
		return nil, err
	}
	if n.Type != repo.TypeDir {
		return nil, errNotDir
	}
	nodes, err := loc.r.ReadDir(ctx, loc.snap, loc.sub)
	if err != nil {
		return nil, err
	}
	for _, c := range nodes {
		if c.Type == repo.TypeFile || c.Type == repo.TypeDir {
			entries = append(entries, dirEntry{nodeInfo{n: c}})
		}
	}
	return entries, nil
}

func (s *SnapshotFileSystem) ReadFile(rpath string) ([]byte, error) {
	f, err := s.Open(rpath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

func (s *SnapshotFileSystem) ReadStream(rpath string) (io.ReadCloser, error) {
	return s.Open(rpath)
}

func (s *SnapshotFileSystem) Open(rpath string) (arozfs.File, error) {
	ctx, cancel := opContext()
	defer cancel()
	loc, err := s.resolve(ctx, rpath)
	if err != nil {
		return nil, err
	}
	info, err := loc.info(ctx)
	if err != nil {
		loc.close()
		return nil, err
	}
	if info.IsDir() {
		entries, err := s.readDir(ctx, loc)
		loc.close()
		if err != nil {
			return nil, err
		}
		return &dirFile{info: info, entries: entries}, nil
	}
	n, _ := loc.node(ctx)
	// The file outlives this call: it reads with its own context and keeps
	// the backup open until it is closed.
	fr, err := loc.r.OpenFile(context.Background(), n)
	if err != nil {
		loc.close()
		return nil, err
	}
	return &snapFile{FileReader: fr, info: info, release: loc.release}, nil
}

func (s *SnapshotFileSystem) OpenFile(rpath string, flag int, perm os.FileMode) (arozfs.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_APPEND|os.O_TRUNC) != 0 {
		return nil, errReadOnly
	}
	return s.Open(rpath)
}

// Glob matches like filepath.Glob, one level at a time.
func (s *SnapshotFileSystem) Glob(wildcard string) ([]string, error) {
	p, err := parseRealPath(wildcard)
	if err != nil {
		return nil, err
	}
	base := realPath(p.username, "/")
	parts := []string{}
	for _, e := range []string{p.job, p.snap} {
		if e != "" {
			parts = append(parts, e)
		}
	}
	if p.sub != "" {
		parts = append(parts, strings.Split(p.sub, "/")...)
	}
	if len(parts) == 0 {
		return []string{base}, nil
	}
	matches := []string{base}
	for _, pattern := range parts {
		var next []string
		for _, dir := range matches {
			entries, err := s.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, e := range entries {
				ok, err := path.Match(pattern, e.Name())
				if err != nil {
					return nil, err
				}
				if ok {
					next = append(next, dir+"/"+e.Name())
				}
			}
		}
		matches = next
	}
	return matches, nil
}

// Walk walks the drive like filepath.Walk with real paths of this drive.
func (s *SnapshotFileSystem) Walk(root string, walkFn filepath.WalkFunc) error {
	info, err := s.Stat(root)
	if err != nil {
		return walkFn(root, nil, err)
	}
	err = s.walk(path.Clean(arozfs.ToSlash(root)), info, walkFn)
	if err == filepath.SkipDir {
		return nil
	}
	return err
}

func (s *SnapshotFileSystem) walk(p string, info os.FileInfo, walkFn filepath.WalkFunc) error {
	if err := walkFn(p, info, nil); err != nil || !info.IsDir() {
		return err
	}
	entries, err := s.ReadDir(p)
	if err != nil {
		return walkFn(p, info, err)
	}
	for _, e := range entries {
		ci, _ := e.Info()
		if err := s.walk(p+"/"+e.Name(), ci, walkFn); err != nil {
			if err == filepath.SkipDir {
				if ci.IsDir() {
					continue
				}
				return nil
			}
			return err
		}
	}
	return nil
}

/*
	Open files
*/

// snapFile is a file of a snapshot.
type snapFile struct {
	*repo.FileReader
	info    os.FileInfo
	release func()
	once    sync.Once
}

func (f *snapFile) Close() error {
	err := f.FileReader.Close()
	f.once.Do(func() {
		if f.release != nil {
			f.release()
		}
	})
	return err
}

func (f *snapFile) Name() string                       { return f.info.Name() }
func (f *snapFile) Stat() (fs.FileInfo, error)         { return f.info, nil }
func (f *snapFile) Chdir() error                       { return errNotDir }
func (f *snapFile) Chmod(fs.FileMode) error            { return errReadOnly }
func (f *snapFile) Chown(int, int) error               { return errReadOnly }
func (f *snapFile) Readdirnames(int) ([]string, error) { return nil, errNotDir }
func (f *snapFile) Readdir(int) ([]fs.FileInfo, error) { return nil, errNotDir }
func (f *snapFile) ReadFrom(io.Reader) (int64, error)  { return 0, errReadOnly }
func (f *snapFile) Sync() error                        { return nil }
func (f *snapFile) Truncate(int64) error               { return errReadOnly }
func (f *snapFile) Write([]byte) (int, error)          { return 0, errReadOnly }
func (f *snapFile) WriteAt([]byte, int64) (int, error) { return 0, errReadOnly }
func (f *snapFile) WriteString(string) (int, error)    { return 0, errReadOnly }

// dirFile is an opened folder.
type dirFile struct {
	info    os.FileInfo
	entries []fs.DirEntry
	pos     int
}

func (d *dirFile) Readdir(n int) ([]fs.FileInfo, error) {
	var out []fs.FileInfo
	for d.pos < len(d.entries) && (n <= 0 || len(out) < n) {
		i, _ := d.entries[d.pos].Info()
		out = append(out, i)
		d.pos++
	}
	if n > 0 && len(out) == 0 {
		return nil, io.EOF
	}
	return out, nil
}

func (d *dirFile) Readdirnames(n int) ([]string, error) {
	infos, err := d.Readdir(n)
	names := make([]string, len(infos))
	for i, info := range infos {
		names[i] = info.Name()
	}
	return names, err
}

func (d *dirFile) Name() string                       { return d.info.Name() }
func (d *dirFile) Stat() (fs.FileInfo, error)         { return d.info, nil }
func (d *dirFile) Close() error                       { return nil }
func (d *dirFile) Chdir() error                       { return nil }
func (d *dirFile) Chmod(fs.FileMode) error            { return errReadOnly }
func (d *dirFile) Chown(int, int) error               { return errReadOnly }
func (d *dirFile) Read([]byte) (int, error)           { return 0, errNotFile }
func (d *dirFile) ReadAt([]byte, int64) (int, error)  { return 0, errNotFile }
func (d *dirFile) ReadFrom(io.Reader) (int64, error)  { return 0, errReadOnly }
func (d *dirFile) Seek(int64, int) (int64, error)     { return 0, errNotFile }
func (d *dirFile) Sync() error                        { return nil }
func (d *dirFile) Truncate(int64) error               { return errReadOnly }
func (d *dirFile) Write([]byte) (int, error)          { return 0, errReadOnly }
func (d *dirFile) WriteAt([]byte, int64) (int, error) { return 0, errReadOnly }
func (d *dirFile) WriteString(string) (int, error)    { return 0, errReadOnly }

/*
	Thumbnails, rendered from a staged copy and cached on this host by
	content (see arozfs.ThumbnailRenderer), so browsing never writes into a
	backup.
*/

// ThumbnailKey identifies a file's content by its stored parts.
func (s *SnapshotFileSystem) ThumbnailKey(rpath string) (string, error) {
	ctx, cancel := opContext()
	defer cancel()
	loc, err := s.resolve(ctx, rpath)
	if err != nil {
		return "", err
	}
	defer loc.close()
	if loc.snap == nil || loc.sub == "" {
		return "", arozfs.ErrNoThumbnail
	}
	n, err := loc.node(ctx)
	if err != nil {
		return "", err
	}
	if n.Type != repo.TypeFile || s.options.Thumbnail == nil {
		return "", arozfs.ErrNoThumbnail
	}
	h := sha256.New()
	for _, id := range n.Content {
		h.Write(id[:])
	}
	return fmt.Sprintf("snapshot-content:%x:%d:%s", h.Sum(nil), n.Size, path.Ext(n.Name)), nil
}

// RenderThumbnail stages the file and renders its thumbnail.
func (s *SnapshotFileSystem) RenderThumbnail(rpath string) ([]byte, error) {
	if s.options.Thumbnail == nil {
		return nil, arozfs.ErrNoThumbnail
	}
	f, err := s.Open(rpath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, _ := f.Stat()
	if info.IsDir() || info.Size() > maxThumbnailSource {
		return nil, arozfs.ErrNoThumbnail
	}
	dir := s.options.BufferDir
	if dir == "" {
		dir = os.TempDir()
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, "snapshotfs-*"+path.Ext(info.Name()))
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	_, err = io.Copy(tmp, f)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, err
	}
	return s.options.Thumbnail(tmp.Name())
}

/*
	Properties (arozfs.StorageInfoProvider)
*/

// StorageInfo describes the backup and snapshot a file comes from.
func (s *SnapshotFileSystem) StorageInfo(rpath string) (arozfs.StorageInfo, error) {
	ctx, cancel := opContext()
	defer cancel()
	loc, err := s.resolve(ctx, rpath)
	if err != nil {
		return arozfs.StorageInfo{}, err
	}
	defer loc.close()
	if loc.isRoot() {
		return arozfs.StorageInfo{}, arozfs.ErrOperationNotSupported
	}
	fields := []arozfs.StorageInfoField{{Key: "Backup", Value: loc.job.Name}}
	if loc.snap != nil {
		fields = append(fields,
			arozfs.StorageInfoField{Key: "Snapshot", Value: loc.snap.ID.String()[:12]},
			arozfs.StorageInfoField{Key: "Taken", Value: loc.snap.Time.Local().Format("2006-01-02 15:04:05")},
			arozfs.StorageInfoField{Key: "Backed up from", Value: loc.snap.Source})
		if loc.snap.Pinned {
			fields = append(fields, arozfs.StorageInfoField{Key: "Pinned", Value: "Yes"})
		}
		if loc.snap.Suspect {
			fields = append(fields, arozfs.StorageInfoField{Key: "Flagged by a safety check", Value: "Yes"})
		}
	} else {
		fields = append(fields, arozfs.StorageInfoField{Key: "Snapshots", Value: fmt.Sprint(len(loc.list.snaps))})
	}
	return arozfs.StorageInfo{
		Type:   "snapshots",
		Title:  "Backup snapshot",
		Fields: fields,
		Items:  []arozfs.StorageInfoItem{},
	}, nil
}

// PathOf returns the virtual path of a path inside a snapshot of one of a
// user's backups ("" for the snapshot's top folder), as the drive shows it.
func (s *SnapshotFileSystem) PathOf(ctx context.Context, username, jobID, snapshotID, sub string) (string, error) {
	jobs := s.jobs(username)
	names := jobNames(jobs)
	for i, j := range jobs {
		if j.ID != jobID {
			continue
		}
		r, release, err := s.resolver.Repository(ctx, jobID)
		if err != nil {
			return "", err
		}
		defer release()
		l, err := s.snapshots(ctx, jobID, r)
		if err != nil {
			return "", err
		}
		sub, err = repo.CleanPath(sub)
		if err != nil {
			return "", err
		}
		for k, sn := range l.snaps {
			if sn.ID.String() == snapshotID {
				p := s.UUID + ":/" + names[i] + "/" + l.names[k]
				if sub != "" {
					p += "/" + sub
				}
				return p, nil
			}
		}
		return "", os.ErrNotExist
	}
	return "", os.ErrNotExist
}
