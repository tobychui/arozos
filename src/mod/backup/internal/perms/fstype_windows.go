package perms

// fsType: Windows has no permission bits on any disk. What Go reports there
// is only the read-only flag.
func fsType(string) string { return "ntfs" }
