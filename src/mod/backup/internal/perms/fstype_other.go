//go:build !linux && !darwin && !windows

package perms

func fsType(string) string { return "" }
