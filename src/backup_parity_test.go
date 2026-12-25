package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/permission"
	"imuslab.com/arozos/mod/storage"
)

// withDrives puts drives into the system storage pool for one test.
func withDrives(t *testing.T, drives ...*fs.FileSystemHandler) {
	t.Helper()
	pool, groups := baseStoragePool, permissionHandler
	t.Cleanup(func() { baseStoragePool, permissionHandler = pool, groups })
	baseStoragePool = &storage.StoragePool{Owner: "system", Storages: drives}
	permissionHandler = &permission.PermissionHandler{}
}

func TestParityHostDrives(t *testing.T) {
	root := t.TempDir()
	dir := func(name string) string {
		p := filepath.Join(root, name)
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	media := &fs.FileSystemHandler{UUID: "media", Name: "Media", Path: dir("media"), Hierarchy: "public", Filesystem: "ext4"}
	withDrives(t,
		media,
		&fs.FileSystemHandler{UUID: "films", Name: "Films", Path: dir("films"), Hierarchy: "user", Filesystem: "ntfs"},
		&fs.FileSystemHandler{UUID: "tmp", Name: "tmp", Path: dir("tmp")},
		&fs.FileSystemHandler{UUID: "ro", Name: "Read only", Path: dir("ro"), ReadOnly: true, Filesystem: "ext4"},
		&fs.FileSystemHandler{UUID: "gone", Name: "Gone", Path: filepath.Join(root, "gone"), Filesystem: "ext4"},
		&fs.FileSystemHandler{UUID: "closed", Name: "Closed", Path: dir("closed"), Closed: true, Filesystem: "ext4"},
		&fs.FileSystemHandler{UUID: "cloud", Name: "Cloud", Path: "example.com", Filesystem: "webdav", RequireBuffer: true},
		&fs.FileSystemHandler{UUID: "share", Name: "Shared with me", Path: dir("share"), Filesystem: "share", ReadOnly: true},
	)
	host := backupHost{}
	var ids []string
	for _, d := range host.ParityDrives() {
		ids = append(ids, d.ID)
		if d.Total <= 0 || d.Free <= 0 || d.Layout == "" {
			t.Errorf("drive %+v", d)
		}
	}
	if strings.Join(ids, " ") != "films media" {
		t.Errorf("drives for a parity set: %v", ids)
	}

	loc, err := host.WholeDrive("media")
	if err != nil || loc.Folder.Local != media.Path || loc.Drive != "Media" || loc.Quota != nil {
		t.Fatalf("whole drive: %+v, %v", loc, err)
	}
	if !loc.Access.CanRead("media:/x") || !loc.Access.CanWrite("media:/x") {
		t.Error("a mounted drive cannot be used")
	}
	media.Closed = true
	if loc.Access.CanRead("media:/x") || loc.Access.CanWrite("media:/x") {
		t.Error("an unmounted drive is still used")
	}
	for id, missing := range map[string]bool{"media": true, "gone": true, "closed": true, "nothere": true, "cloud": false, "tmp": false, "share": false} {
		_, err := host.WholeDrive(id)
		if err == nil || errors.Is(err, backupmgr.ErrUnavailable) != missing {
			t.Errorf("%s: %v", id, err)
		}
	}
}

// A set made through the host protects real folders from their top on.
func TestParitySetOverDrives(t *testing.T) {
	root := t.TempDir()
	var drives []*fs.FileSystemHandler
	for _, id := range []string{"d1", "d2", "p1"} {
		p := filepath.Join(root, id)
		if err := os.MkdirAll(filepath.Join(p, "users", "alice"), 0o755); err != nil {
			t.Fatal(err)
		}
		drives = append(drives, &fs.FileSystemHandler{UUID: id, Name: "Drive " + id, Path: p, Hierarchy: "user", Filesystem: "ext4"})
	}
	if err := os.WriteFile(filepath.Join(root, "d1", "users", "alice", "a.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	withDrives(t, drives...)
	m, err := backupmgr.New(backupmgr.Options{DataDir: t.TempDir(), Host: backupHost{}})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	ps := backupmgr.ParitySet{Name: "Set", Schedule: backupmgr.Schedule{Type: backupmgr.ScheduleManual}}

	// The test folders are on one disk, which needs a confirmation where
	// the disk is known.
	v, err := m.AddParity(context.Background(), ps, []string{"d1", "d2"}, []string{"p1"}, false)
	var doubts *backupmgr.ConfirmError
	if errors.As(err, &doubts) {
		rec := httptest.NewRecorder()
		parityError(rec, err)
		var answer struct {
			Confirm []backupmgr.ParityWarning
			Error   string
		}
		if json.Unmarshal(rec.Body.Bytes(), &answer) != nil || len(answer.Confirm) == 0 || answer.Error != "" {
			t.Errorf("doubts are answered with %s", rec.Body)
		}
		v, err = m.AddParity(context.Background(), ps, []string{"d1", "d2"}, []string{"p1"}, true)
	}
	if err != nil {
		t.Fatal(err)
	}
	if !m.HasParitySet(v.ID) || m.HasParitySet("x") || len(m.ParityDriveIDs()) != 1 || m.ParityDriveIDs()[0] != "p1" {
		t.Errorf("the set is not listed: %v", m.ParityDriveIDs())
	}
	ch, err := m.ParityChanges(context.Background(), v.ID)
	if err != nil || ch.AddedTotal != 1 || ch.Added[0].Path != "users/alice/a.txt" {
		t.Errorf("changes: %+v, %v", ch, err)
	}
}

func TestReadParitySet(t *testing.T) {
	post := func(set string) (paritySetInput, backupmgr.ParitySet, error) {
		r := httptest.NewRequest("POST", "/system/backup/parity/create", strings.NewReader(url.Values{"set": {set}}.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		return readParitySet(r)
	}
	in, ps, err := post(`{"name":"Media","data":["a","b"],"parity":["c"],"schedule":{"type":"daily","at":"03:00"},"scrubDays":30,"paused":true}`)
	if err != nil || len(in.Data) != 2 || in.Parity[0] != "c" || ps.Name != "Media" || ps.Schedule.At != "03:00" || ps.ScrubDays != 30 || ps.Paused {
		t.Errorf("read %+v %+v, %v", in, ps, err)
	}
	for _, bad := range []string{"", "[", `"x"`} {
		if _, _, err := post(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}
