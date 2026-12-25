package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
)

// The package makes ./system/storage when it is loaded, which in a test is in
// the source folder.
func TestMain(m *testing.M) {
	code := m.Run()
	os.Remove(filepath.Join("system", "storage")) //Only removes an empty folder
	os.Remove("system")
	os.Exit(code)
}

// closeCounter is a drive that only knows how to be closed
type closeCounter struct {
	filesystem.FileSystemAbstraction
	closed int
}

func (c *closeCounter) Close() error {
	c.closed++
	return nil
}

func newTestPool(t *testing.T, ids ...string) *StoragePool {
	t.Helper()
	handlers := []*filesystem.FileSystemHandler{}
	for _, id := range ids {
		handlers = append(handlers, &filesystem.FileSystemHandler{UUID: id})
	}
	pool, err := NewStoragePool(handlers, "system")
	if err != nil {
		t.Fatalf("NewStoragePool: %v", err)
	}
	return pool
}

func poolIDs(pool *StoragePool) []string {
	ids := []string{}
	for _, fsh := range pool.Storages {
		ids = append(ids, fsh.UUID)
	}
	return ids
}

func TestNewStoragePoolKeepsItsOwnList(t *testing.T) {
	handlers := []*filesystem.FileSystemHandler{{UUID: "a"}, {UUID: "b"}}
	pool, err := NewStoragePool(handlers, "staff")
	if err != nil {
		t.Fatalf("NewStoragePool: %v", err)
	}
	handlers[0] = &filesystem.FileSystemHandler{UUID: "changed"}

	if pool.Owner != "staff" {
		t.Errorf("owner %q, want staff", pool.Owner)
	}
	if !pool.ContainDiskID("a") || !pool.ContainDiskID("b") || pool.ContainDiskID("changed") {
		t.Errorf("drives %v, want a and b", poolIDs(pool))
	}
}

func TestGetFsHandlerByUUID(t *testing.T) {
	pool := newTestPool(t, "user", "data")
	for _, c := range []struct {
		name, uuid, want string
	}{
		{"plain id", "data", "data"},
		{"with a colon", "data:", "data"},
		{"a whole virtual path", "user:/Desktop/a.txt", "user"},
		{"unknown id", "other", ""},
		{"empty", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			fsh, err := pool.GetFsHandlerByUUID(c.uuid)
			if c.want == "" {
				if !errors.Is(err, arozfs.ErrFSHNotFOund) || fsh != nil {
					t.Errorf("got %v, %v, want not found", fsh, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("GetFsHandlerByUUID(%q): %v", c.uuid, err)
			}
			if fsh.UUID != c.want {
				t.Errorf("got drive %q, want %q", fsh.UUID, c.want)
			}
		})
	}
}

func TestGetFSHandlerFromVirtualPath(t *testing.T) {
	pool := newTestPool(t, "data")
	for _, c := range []struct {
		name, vpath, subpath string
		ok                   bool
	}{
		{"a file", "data:/photos/a.jpg", "/photos/a.jpg", true},
		{"the drive root", "data:/", "", true},
		{"unknown drive", "other:/a.jpg", "", false},
		{"no drive id", "photos/a.jpg", "", false},
		{"leaving the drive", "data:/../a.jpg", "", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			fsh, subpath, err := pool.GetFSHandlerFromVirtualPath(c.vpath)
			if !c.ok {
				if err == nil || fsh != nil {
					t.Errorf("got %v, %v, want an error", fsh, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("GetFSHandlerFromVirtualPath(%q): %v", c.vpath, err)
			}
			if fsh.UUID != "data" || subpath != c.subpath {
				t.Errorf("got %q, %q, want data, %q", fsh.UUID, subpath, c.subpath)
			}
		})
	}
}

func TestAttachFsHandlerRefusesUsedID(t *testing.T) {
	pool := newTestPool(t, "a")
	if err := pool.AttachFsHandler(&filesystem.FileSystemHandler{UUID: "b"}); err != nil {
		t.Fatalf("attaching a new drive: %v", err)
	}
	if err := pool.AttachFsHandler(&filesystem.FileSystemHandler{UUID: "a"}); err == nil {
		t.Error("attached a second drive with the id a")
	}
	if got := len(pool.Storages); got != 2 {
		t.Errorf("%d drives %v, want 2", got, poolIDs(pool))
	}
}

func TestDetachFsHandler(t *testing.T) {
	for _, c := range []struct {
		name, detach string
		left         int
	}{
		{"one of them", "a", 1},
		{"unknown id", "other", 2},
	} {
		t.Run(c.name, func(t *testing.T) {
			pool := newTestPool(t, "a", "b")
			pool.DetachFsHandler(c.detach)
			if len(pool.Storages) != c.left || pool.ContainDiskID(c.detach) {
				t.Errorf("drives %v after detaching %q", poolIDs(pool), c.detach)
			}
		})
	}
}

func TestCloseSkipsClosedDrives(t *testing.T) {
	open, closed := &closeCounter{}, &closeCounter{}
	pool, err := NewStoragePool([]*filesystem.FileSystemHandler{
		{UUID: "open", FileSystemAbstraction: open},
		{UUID: "closed", FileSystemAbstraction: closed, Closed: true},
	}, "system")
	if err != nil {
		t.Fatalf("NewStoragePool: %v", err)
	}
	pool.Close()
	pool.Close()

	if open.closed != 1 || closed.closed != 0 {
		t.Errorf("closed %d and %d times, want 1 and 0", open.closed, closed.closed)
	}
}

func TestGetDriveCapacity(t *testing.T) {
	free, total, available := GetDriveCapacity(t.TempDir())
	if total == 0 || free > total || available > total {
		t.Errorf("free %d, total %d, available %d", free, total, available)
	}
}
