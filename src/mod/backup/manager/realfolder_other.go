//go:build !windows

package manager

import "path/filepath"

// finalPath is where a folder really is, through symbolic links. It must
// exist.
func finalPath(p string) (string, error) {
	return filepath.EvalSymlinks(p)
}
