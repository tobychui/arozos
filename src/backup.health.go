package main

import (
	"errors"
	"os"
	"path/filepath"

	backupmgr "imuslab.com/arozos/mod/backup/manager"
	"imuslab.com/arozos/mod/disk/smart"
	fs "imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/arozfs"
	"imuslab.com/arozos/mod/storage/du"
)

/*
	backup.health.go

	What Backup Center asks ArozOS about the disks under a job's folders:
	their SMART health (mod/disk/smart, only while hardware management is
	on) and the free space of backup drives, for the space forecast.
*/

// driveMissing is the error of a drive that is not there now, such as an
// unplugged disk. It unwraps to backupmgr.ErrUnavailable, so scheduled runs
// wait for the drive instead of failing.
type driveMissing struct{ msg string }

func (e driveMissing) Error() string { return e.msg }
func (e driveMissing) Unwrap() error { return backupmgr.ErrUnavailable }

// localFolderOf returns where a job folder is on this machine, for drives
// that are local disks.
func localFolderOf(owner, vpath string) (*fs.FileSystemHandler, string, error) {
	userinfo, err := userHandler.GetUserInfoFromUsername(owner)
	if err != nil {
		return nil, "", err
	}
	fsh, err := backupDriveOf(userinfo, vpath)
	if err != nil {
		return nil, "", err
	}
	if fsh.RequireBuffer || arozfs.IsNetworkDrive(fsh.Filesystem) {
		return nil, "", backupmgr.ErrNoDiskHealth
	}
	rpath, err := fsh.FileSystemAbstraction.VirtualPathToRealPath(vpath, owner)
	if err != nil {
		return nil, "", err
	}
	abs, err := filepath.Abs(rpath)
	if err != nil {
		return nil, "", err
	}
	// A backup folder that is not made yet is on the drive's disk too.
	for i := 0; i < 64; i++ {
		if _, err := os.Stat(abs); err == nil {
			break
		}
		up := filepath.Dir(abs)
		if up == abs {
			break
		}
		abs = up
	}
	return fsh, abs, nil
}

// DiskHealth asks the disk under a job folder how it is doing.
func (backupHost) DiskHealth(owner, vpath string) (backupmgr.DiskHealth, error) {
	if !*allow_hardware_management {
		return backupmgr.DiskHealth{}, backupmgr.ErrNoDiskHealth
	}
	_, abs, err := localFolderOf(owner, vpath)
	if err != nil {
		return backupmgr.DiskHealth{}, backupmgr.ErrNoDiskHealth
	}
	return diskHealthAt(abs)
}

// diskHealthAt asks the disk that holds a folder of this machine.
func diskHealthAt(abs string) (backupmgr.DiskHealth, error) {
	h, err := smart.HealthOf(abs)
	if err != nil {
		return backupmgr.DiskHealth{}, errors.Join(backupmgr.ErrNoDiskHealth, err)
	}
	name := h.Model
	if name == "" {
		name = h.Device
	}
	return backupmgr.DiskHealth{Disk: name, Serial: h.Serial, Status: h.Status, Detail: h.Detail, Checked: h.Checked}, nil
}

// Space reads the free space of the drive under a job folder.
func (backupHost) Space(owner, vpath string) (int64, int64, error) {
	_, abs, err := localFolderOf(owner, vpath)
	if err != nil {
		return 0, 0, err
	}
	usage := du.NewDiskUsage(abs)
	if usage == nil || usage.Size() == 0 {
		return 0, 0, errors.New("the size of this drive is not known")
	}
	return int64(usage.Available()), int64(usage.Size()), nil
}
