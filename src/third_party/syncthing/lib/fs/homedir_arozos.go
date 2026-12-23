// Added by scripts/vendor-syncthing.sh, not part of Syncthing

package fs

import (
	"os"
	"os/user"
	"path/filepath"
)

// homeDirWithFallback returns the home folder of the account, also where the
// environment does not name one, like in a systemd service without User=.
// lib/locations panics as the program starts when there is none, so the last
// resort is a folder name below the temp folder. It is not created: ArozOS
// sets every Syncthing folder itself before it starts Syncthing.
func homeDirWithFallback() (string, error) {
	if home, err := os.UserHomeDir(); err == nil {
		return home, nil
	}
	if u, err := user.Current(); err == nil && filepath.IsAbs(u.HomeDir) {
		return u.HomeDir, nil
	}
	return filepath.Join(os.TempDir(), "arozos-syncthing-home"), nil
}
