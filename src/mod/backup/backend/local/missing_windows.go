//go:build windows

package local

// throughFile is always false on Windows, which reports "a\b" with a file
// at "a" as a missing path (fs.ErrNotExist) already.
func throughFile(error) bool {
	return false
}
