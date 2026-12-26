package perms

import (
	"io/fs"
	"runtime"
	"testing"
)

func TestForCopy(t *testing.T) {
	for _, tt := range []struct {
		mode fs.FileMode
		dir  bool
		want fs.FileMode
	}{
		{0o644, false, 0o644},
		{0o755, false, 0o755},
		{0o600, false, 0o600},
		{0o444, false, 0o444},                 // read only stays read only
		{0o777, false, 0o775},                 // others never get write access
		{0o666, false, 0o664},                 // nor from what Windows made up
		{0o040, false, 0o440},                 // the owner can read the copy
		{0o755 | fs.ModeSetuid, false, 0o755}, // never as somebody else
		{0o755 | fs.ModeSetgid | fs.ModeSticky, false, 0o755},
		{0, false, 0}, // not known
		{fs.ModeDir | 0o750, true, 0o750},
		{fs.ModeDir | 0o777 | fs.ModeSticky, true, 0o775},
		{fs.ModeDir | 0o555, true, 0o755}, // later runs must be able to write into it
		{fs.ModeDir, true, 0},
	} {
		if got := ForCopy(tt.mode, tt.dir); got != tt.want {
			t.Errorf("ForCopy(%v, %v) = %o, want %o", tt.mode, tt.dir, got, tt.want)
		}
	}
}

func TestInventedModes(t *testing.T) {
	for _, name := range []string{"exfat", "vfat", "msdos", "ntfs", "NTFS", "ntfs3", "fuseblk", "cifs", "smb3", "smbfs", "webdav"} {
		if !invented(name) {
			t.Errorf("the permissions of %s were taken for real", name)
		}
	}
	for _, name := range []string{"", "ext4", "btrfs", "xfs", "zfs", "apfs", "hfs", "nfs", "nfs4", "tmpfs", "overlay", "f2fs", "fuse.mergerfs"} {
		if invented(name) {
			t.Errorf("the permissions of %q were not trusted", name)
		}
	}
}

func TestMountType(t *testing.T) {
	const info = `25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
40 25 8:17 / /media/usb\040disk rw,nosuid shared:20 master:3 - exfat /dev/sdb1 rw,uid=1000
41 25 8:33 / /media/ntfs rw - fuseblk /dev/sdc1 rw,user_id=0
42 25 0:55 / /mnt/share rw - cifs //nas/share rw
broken line
43 25 8:49 / /x rw -
`
	for _, tt := range []struct {
		major, minor uint64
		want         string
	}{{8, 1, "ext4"}, {8, 17, "exfat"}, {8, 33, "fuseblk"}, {0, 55, "cifs"}, {8, 49, ""}, {9, 9, ""}} {
		if got := mountType(info, tt.major, tt.minor); got != tt.want {
			t.Errorf("mountType(%d:%d) = %q, want %q", tt.major, tt.minor, got, tt.want)
		}
	}
}

func TestKept(t *testing.T) {
	dir := t.TempDir()
	t.Logf("%s is on %q", dir, fsType(dir))
	if got, want := Kept(dir), runtime.GOOS != "windows"; got != want {
		t.Errorf("Kept(a temp folder) = %v, want %v", got, want)
	}
	if runtime.GOOS != "windows" && !Kept(dir+"/missing") {
		t.Error("a folder on an unknown file system was not trusted")
	}
}
