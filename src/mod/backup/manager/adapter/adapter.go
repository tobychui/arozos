// Package adapter connects the backup engine to ArozOS drives: a folder of
// any drive (a FileSystemAbstraction) becomes a source.Source to back up or
// a backend.Tree to back up into.
//
// Every call asks the job owner's access again (Access), so a job can never
// reach past what its owner may touch, and a job whose owner lost access
// stops with a clear reason instead of running with system rights. Writes
// into a drive with per-user folders are charged to the owner's storage
// quota (Quota).
//
// Folders on local disks use the engine's own backend/local and
// source/localdir, which write atomically, confine every path with os.Root
// and never follow symbolic links; folders on network drives go through the
// drive's FileSystemAbstraction (fsTree, fsSource).
package adapter

import (
	"errors"
	"fmt"
	"os"
	"strings"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/source"
	"imuslab.com/arozos/mod/backup/source/localdir"
	"imuslab.com/arozos/mod/filesystem"
)

// ErrAccess is returned when the job owner may no longer read or write the
// folder. errors.Is(err, ErrAccess) tells a run to stop with that reason.
var ErrAccess = errors.New("the owner of this backup job has no access to this folder")

// Access answers what the job owner may do with a virtual path, such as
// "user:/Photos/a.jpg". The host asks the user's drive access rules.
type Access interface {
	CanRead(vpath string) bool
	CanWrite(vpath string) bool
}

// Quota charges writes into a drive with per-user folders to the owner.
// A nil Quota charges nothing.
type Quota interface {
	HaveSpace(size int64) bool
	Allocate(size int64)
	Reclaim(size int64)
}

// Folder is a folder of an ArozOS drive.
type Folder struct {
	// VPath is the virtual path of the folder, such as "user:/Photos".
	VPath string
	// FS is the drive's abstraction and Root the folder's real path in it.
	FS   filesystem.FileSystemAbstraction
	Root string
	// Local is the absolute path on this machine for folders of local
	// disks, "" for network drives.
	Local string
	// ReadOnly drives refuse every write.
	ReadOnly bool
	// Permissions says that a network drive reports the real Unix permission
	// bits of its files, as SFTP does. Other protocols have none, and their
	// drives make some up, which a backup must not take over.
	Permissions bool
}

func (f Folder) vpath(name string) string {
	base := strings.TrimSuffix(f.VPath, "/")
	if name == "" {
		return base + "/"
	}
	return base + "/" + name
}

// OpenSource opens a folder to back up. The folder must exist and be
// readable by the owner.
func OpenSource(f Folder, access Access) (source.Source, error) {
	if access == nil {
		return nil, errors.New("adapter: no access checker")
	}
	if !access.CanRead(f.vpath("")) {
		return nil, fmt.Errorf("%w: %s", ErrAccess, f.VPath)
	}
	var inner source.Source
	if f.Local != "" {
		dir, err := localdir.Open(f.Local)
		if err != nil {
			return nil, err
		}
		inner = dir
	} else {
		s, err := newFSSource(f)
		if err != nil {
			return nil, err
		}
		inner = s
	}
	return &checkedSource{inner: inner, folder: f, access: access}, nil
}

// OpenTarget opens a folder to back up into, creating it when missing. The
// owner must be able to write it.
func OpenTarget(f Folder, access Access, quota Quota) (backend.Tree, error) {
	if access == nil {
		return nil, errors.New("adapter: no access checker")
	}
	if f.ReadOnly || !access.CanWrite(f.vpath("")) {
		return nil, fmt.Errorf("%w: %s", ErrAccess, f.VPath)
	}
	var inner backend.Tree
	if f.Local != "" {
		if err := os.MkdirAll(f.Local, 0o775); err != nil {
			return nil, err
		}
		t, err := local.OpenWith(f.Local, local.Options{FileMode: 0o664, DirMode: 0o775})
		if err != nil {
			return nil, err
		}
		inner = t
	} else {
		t, err := newFSTree(f, true)
		if err != nil {
			return nil, err
		}
		inner = t
	}
	return &checkedTree{inner: inner, folder: f, access: access, quota: quota}, nil
}

// OpenTargetReadOnly opens a folder that holds a backup for reading: the
// owner needs read access only, and every write is refused.
func OpenTargetReadOnly(f Folder, access Access) (backend.Tree, error) {
	if access == nil {
		return nil, errors.New("adapter: no access checker")
	}
	if !access.CanRead(f.vpath("")) {
		return nil, fmt.Errorf("%w: %s", ErrAccess, f.VPath)
	}
	var inner backend.Tree
	if f.Local != "" {
		t, err := local.Open(f.Local)
		if err != nil {
			return nil, err
		}
		inner = t
	} else {
		t, err := newFSTree(f, false)
		if err != nil {
			return nil, err
		}
		inner = t
	}
	return backend.ReadOnlyTree(&checkedTree{inner: inner, folder: f, access: access}), nil
}
