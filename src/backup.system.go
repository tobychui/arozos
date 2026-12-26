package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/backup/source/localdir"
	"imuslab.com/arozos/mod/database"
)

/*
	backup.system.go

	The "Server settings and accounts" source of Backup Center
	(backupmgr.SystemSource): the system folder, which holds the accounts,
	permission groups, storage pools, drive access rules and every
	module's settings. Caches, logs and the programs that releases bring
	are left out. A database ArozOS has open is backed up as a consistent
	copy (database.Export) rather than as a file that may be written to at
	the same time.

	It holds the keys of the server's accounts, drives and backups, so only
	administrators may back it up, and the manager sends it to a backup
	server only as an encrypted versioned backup.
*/

// systemStateRoot is the folder backed up.
var systemStateRoot = "./system"

// systemStateSkip are the parts of the system folder left out: what is
// made again by itself, and what a release brings.
var systemStateSkip = map[string]bool{
	"cache":        true,
	"logs":         true,
	"backup/tools": true,
	"disk/smart":   true,
}

// SystemState opens the system folder for an administrator.
func (backupHost) SystemState(owner string) (source.Source, error) {
	userinfo, err := userHandler.GetUserInfoFromUsername(owner)
	if err != nil {
		return nil, errors.New("the owner of this backup no longer exists")
	}
	if !userinfo.IsAdmin() {
		return nil, errors.New("only administrators may back up the server's settings and accounts")
	}
	return openSystemState(systemStateRoot, filepath.Join(*tmp_directory, "backup"))
}

// systemState is a source.Source over the system folder.
type systemState struct {
	dir   *localdir.Dir
	root  string // absolute
	cache string // where database copies go; made on first use

	mu     sync.Mutex
	tmp    string
	staged map[string]stagedFile // by source path
}

type stagedFile struct {
	file  string
	entry source.Entry
}

func openSystemState(root, cache string) (*systemState, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	dir, err := localdir.Open(abs)
	if err != nil {
		return nil, err
	}
	return &systemState{dir: dir, root: abs, cache: cache, staged: map[string]stagedFile{}}, nil
}

func skippedSystemPath(p string) bool {
	for k := range systemStateSkip {
		if p == k || strings.HasPrefix(p, k+"/") {
			return true
		}
	}
	return false
}

// stage returns the copy of an open database at p, making it the first
// time; ok is false for anything else.
func (s *systemState) stage(e source.Entry) (stagedFile, bool, error) {
	if e.Kind != source.KindFile || !strings.HasSuffix(strings.ToLower(e.Path), ".db") {
		return stagedFile{}, false, nil
	}
	db := database.Opened(filepath.Join(s.root, filepath.FromSlash(e.Path)))
	if db == nil {
		return stagedFile{}, false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if f, ok := s.staged[e.Path]; ok {
		return f, true, nil
	}
	if s.tmp == "" {
		if err := os.MkdirAll(s.cache, 0o700); err != nil {
			return stagedFile{}, true, err
		}
		tmp, err := os.MkdirTemp(s.cache, "system-")
		if err != nil {
			return stagedFile{}, true, err
		}
		s.tmp = tmp
	}
	out, err := os.CreateTemp(s.tmp, "db-")
	if err != nil {
		return stagedFile{}, true, err
	}
	n, err := db.Export(out)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(out.Name())
		return stagedFile{}, true, err
	}
	e.Size, e.ModTime = n, time.Now()
	f := stagedFile{file: out.Name(), entry: e}
	s.staged[e.Path] = f
	return f, true, nil
}

func (s *systemState) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	if skippedSystemPath(dir) {
		return nil, source.ErrNotExist
	}
	list, err := s.dir.ReadDir(ctx, dir)
	if err != nil {
		return nil, err
	}
	out := list[:0]
	for _, e := range list {
		if skippedSystemPath(e.Path) {
			continue
		}
		if f, ok, err := s.stage(e); ok {
			if err != nil {
				return nil, err
			}
			e = f.entry
		}
		out = append(out, e)
	}
	return out, nil
}

func (s *systemState) Stat(ctx context.Context, p string) (source.Entry, error) {
	if skippedSystemPath(p) {
		return source.Entry{}, source.ErrNotExist
	}
	e, err := s.dir.Stat(ctx, p)
	if err != nil {
		return e, err
	}
	if f, ok, err := s.stage(e); ok {
		return f.entry, err
	}
	return e, nil
}

func (s *systemState) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	e, err := s.Stat(ctx, p)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	f, ok := s.staged[e.Path]
	s.mu.Unlock()
	if ok {
		return os.Open(f.file)
	}
	return s.dir.Open(ctx, p)
}

func (s *systemState) Close() error {
	s.mu.Lock()
	tmp := s.tmp
	s.tmp, s.staged = "", map[string]stagedFile{}
	s.mu.Unlock()
	if tmp != "" {
		os.RemoveAll(tmp)
	}
	return s.dir.Close()
}
