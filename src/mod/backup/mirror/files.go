package mirror

import (
	"context"
	"errors"
	"io"

	"imuslab.com/arozos/mod/backup/backend"
)

// Files calls fn for every file the hash list of the last finished run
// names, in the list's order. It reports false, and calls nothing, when no
// run has finished on the target yet. An error from fn stops it and is
// returned.
func (t *Target) Files(ctx context.Context, fn func(Entry) error) (bool, error) {
	rc, err := t.tree.Get(ctx, HashListName, 0, -1)
	if errors.Is(err, backend.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer rc.Close()
	lr, err := newListReader(rc, listFormat)
	if err != nil {
		return true, err
	}
	for {
		if err := ctx.Err(); err != nil {
			return true, err
		}
		e, err := lr.Next()
		if err == io.EOF {
			return true, nil
		}
		if err != nil {
			return true, err
		}
		if err := fn(e); err != nil {
			return true, err
		}
	}
}
