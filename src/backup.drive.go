package main

/*
	snapshots:/ - the snapshots of each user's versioned backups

	Mounts the drive of mod/filesystem/abstractions/snapshotfs into the base
	storage pool. Every user sees their own versioned backups there, one
	folder per backup and one per snapshot, so web apps open a backed up
	file by path before it is restored. The File Manager lists the drive
	among the devices only for users who keep versioned backups.

	The drive is read only, which the file operation handlers check, and
	the Backup Center refuses it as a folder to back up from or to.
*/

import (
	"context"
	"path/filepath"
	"time"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/backup/repo"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/snapshotfs"
	"imuslab.com/arozos/mod/filesystem/metadata"
	"imuslab.com/arozos/mod/storage/access"
	"imuslab.com/arozos/mod/user"
)

// snapshotDrive is the mounted drive; nil when another storage uses its id.
var snapshotDrive *snapshotfs.SnapshotFileSystem

// snapshotDriveResolver hands the drive the Backup Center's jobs. The drive
// is mounted before the Backup Center starts, so it is looked up per call.
type snapshotDriveResolver struct{}

func (snapshotDriveResolver) Jobs(username string) []snapshotfs.Job {
	if backupManager == nil || moduleHandler == nil || moduleHandler.IsModuleDisabled(backupModuleName) {
		return nil
	}
	out := []snapshotfs.Job{}
	for _, v := range backupManager.Jobs(func(j backupmgr.Job) bool {
		return j.Owner == username && j.Kind == backupmgr.KindVersioned
	}) {
		out = append(out, snapshotfs.Job{ID: v.ID, Name: v.Name})
	}
	return out
}

func (snapshotDriveResolver) Repository(ctx context.Context, jobID string) (*repo.Repository, func(), error) {
	if backupManager == nil {
		return nil, nil, backupmgr.ErrClosed
	}
	return backupManager.Repository(ctx, jobID)
}

func newSnapshotDriveHandler() *fs.FileSystemHandler {
	snapshotDrive = snapshotfs.New(access.SnapshotsDriveID, snapshotDriveResolver{}, snapshotfs.Options{
		Thumbnail: metadata.RenderLocalFile,
		BufferDir: filepath.Join(*tmp_directory, "snapshotfs"),
	})
	return &fs.FileSystemHandler{
		Name:                  "Backup snapshots",
		UUID:                  access.SnapshotsDriveID,
		Path:                  access.SnapshotsDriveID + ":/",
		Hierarchy:             "public",
		HierarchyConfig:       fs.DefaultEmptyHierarchySpecificConfig,
		ReadOnly:              true,
		RequireBuffer:         false,
		InitiationTime:        time.Now().Unix(),
		FileSystemAbstraction: snapshotDrive,
		Filesystem:            "snapshots",
		StartOptions: fs.FileSystemOption{
			Name:       "Backup snapshots",
			Uuid:       access.SnapshotsDriveID,
			Path:       access.SnapshotsDriveID + ":/",
			Access:     "readonly",
			Hierarchy:  "public",
			Filesystem: "snapshots",
		},
		RuntimePersistenceConfig: fs.RuntimePersistenceConfig{
			LocalBufferPath: *tmp_directory,
		},
	}
}

// snapshotDriveAttach adds the drive to the handlers of the base storage
// pool, unless a configured storage already uses its id.
func snapshotDriveAttach(handlers []*fs.FileSystemHandler) []*fs.FileSystemHandler {
	for _, fsh := range handlers {
		if fsh.UUID == access.SnapshotsDriveID {
			systemWideLogger.PrintAndLog("Storage", "A storage is mounted as "+access.SnapshotsDriveID+
				":/, where the snapshots of versioned backups would appear. Give it another id to browse backups there.", nil)
			return handlers
		}
	}
	return append(handlers, newSnapshotDriveHandler())
}

// isSnapshotDrive reports whether a drive is snapshots:/.
func isSnapshotDrive(fsh *fs.FileSystemHandler) bool {
	if fsh == nil {
		return false
	}
	_, ok := fsh.FileSystemAbstraction.(*snapshotfs.SnapshotFileSystem)
	return ok
}

// snapshotDriveShown reports whether the File Manager lists the drive for a
// user: only while they keep versioned backups.
func snapshotDriveShown(userinfo *user.User) bool {
	return len(snapshotDriveResolver{}.Jobs(userinfo.Username)) > 0
}

// snapshotDriveChanged makes the drive read a backup's snapshots again.
func snapshotDriveChanged(jobID string) {
	if snapshotDrive != nil {
		snapshotDrive.Forget(jobID)
	}
}
