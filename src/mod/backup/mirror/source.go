package mirror

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"strings"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/source"
)

// Source reads the backed up files of a target as a source, so another
// mirror run can copy the backup somewhere else: a second copy of it on
// another disk keeps the same paths and times, and each can repair the
// other (RepairOptions.From). The .arozbackup folder, with the recycle
// area, is left out. The source only reads; it does not close the tree.
func (t *Target) Source() source.Source {
	return &targetSource{tree: t.tree}
}

type targetSource struct {
	tree backend.Tree
}

// hidden reports whether a path is the backup's own folder or inside it.
func hidden(p string) bool {
	return p == backup.MetaDir || strings.HasPrefix(p, backup.MetaDir+"/")
}

func entryOf(i backend.Info) source.Entry {
	e := source.Entry{Path: i.Name, Kind: source.KindFile, Size: i.Size, ModTime: i.ModTime, Mode: i.Mode}
	if i.IsDir {
		e.Kind, e.Size, e.Mode = source.KindDir, 0, fs.ModeDir|i.Mode
	}
	return e
}

func (s *targetSource) ReadDir(ctx context.Context, dir string) ([]source.Entry, error) {
	if hidden(dir) {
		return nil, source.ErrNotExist
	}
	infos, err := s.tree.ReadDir(ctx, dir)
	if err != nil {
		return nil, sourceErr(err)
	}
	out := make([]source.Entry, 0, len(infos))
	for _, i := range infos {
		if dir == "" && i.Name == backup.MetaDir {
			continue
		}
		e := entryOf(i)
		if dir != "" && !strings.HasPrefix(i.Name, dir+"/") {
			e.Path = dir + "/" + i.Name
		}
		out = append(out, e)
	}
	return out, nil
}

func (s *targetSource) Open(ctx context.Context, p string) (io.ReadCloser, error) {
	if hidden(p) {
		return nil, source.ErrNotExist
	}
	i, err := s.tree.Stat(ctx, p)
	if err != nil {
		return nil, sourceErr(err)
	}
	if i.IsDir {
		return nil, source.ErrNotRegular
	}
	rc, err := s.tree.Get(ctx, p, 0, -1)
	return rc, sourceErr(err)
}

func (s *targetSource) Stat(ctx context.Context, p string) (source.Entry, error) {
	if hidden(p) {
		return source.Entry{}, source.ErrNotExist
	}
	i, err := s.tree.Stat(ctx, p)
	if err != nil {
		return source.Entry{}, sourceErr(err)
	}
	e := entryOf(i)
	e.Path = p
	return e, nil
}

func (s *targetSource) Close() error { return nil }

// sourceErr maps the backend's errors to the source's.
func sourceErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, backend.ErrNotExist):
		return source.ErrNotExist
	case errors.Is(err, backend.ErrNotDir):
		return source.ErrNotDir
	}
	return err
}
