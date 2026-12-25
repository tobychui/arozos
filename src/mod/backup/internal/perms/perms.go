// Package perms holds the rules for the Unix permission bits of backed up
// files: which bits a copy gets, and which file systems have bits worth
// copying.
package perms

import (
	"io/fs"
	"strconv"
	"strings"
)

// ForCopy returns the permission bits for a copy of a file or folder, or 0
// when the original's are not known. The bits are the original's, except:
//
//   - setuid, setgid and sticky are never copied: a backup must not be a way
//     to make a program run as somebody else;
//   - nobody else gets write access through "others";
//   - the owner can always read a file, and use a folder, or the copy could
//     be neither read nor kept up to date.
func ForCopy(mode fs.FileMode, dir bool) fs.FileMode {
	p := mode.Perm()
	if p == 0 {
		return 0
	}
	p &^= 0o002
	if dir {
		return p | 0o700
	}
	return p | 0o400
}

// Kept reports whether the file system that holds dir stores permission bits.
// Others make them up, often as "everybody may run everything", and copying
// that would turn every photo of a USB stick into a program. When the file
// system is not known the answer is true.
func Kept(dir string) bool {
	return !invented(fsType(dir))
}

// invented lists the file systems, by the name the system gives them, whose
// permission bits come from how they are mounted. "fuseblk" is a disk mounted
// by a program, which on Linux means ntfs-3g or exfat-fuse.
func invented(fsType string) bool {
	switch strings.ToLower(fsType) {
	case "vfat", "msdos", "fat", "exfat", "ntfs", "ntfs3", "fuseblk", "cifs", "smb3", "smbfs", "webdav", "davfs":
		return true
	}
	return false
}

// mountType finds the type of the file system with this device number in the
// text of Linux's mountinfo; "" when it is not listed.
func mountType(mountinfo string, major, minor uint64) string {
	dev := strconv.FormatUint(major, 10) + ":" + strconv.FormatUint(minor, 10)
	for _, line := range strings.Split(mountinfo, "\n") {
		// 36 35 98:0 /root /mnt rw,noatime shared:1 - ext4 /dev/sda1 rw
		left, right, ok := strings.Cut(line, " - ")
		f, t := strings.Fields(left), strings.Fields(right)
		if ok && len(f) > 2 && len(t) > 0 && f[2] == dev {
			return t[0]
		}
	}
	return ""
}
