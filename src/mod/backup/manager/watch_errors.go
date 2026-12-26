package manager

import (
	"errors"
	"strings"
)

// watchError explains the errors starting a watch gives most often.
func watchError(err error) error {
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "no space left") || strings.Contains(msg, "too many open files"):
		// inotify: fs.inotify.max_user_watches or max_user_instances.
		return errors.New("the system's limit of watched folders is reached; raise fs.inotify.max_user_watches, or use a schedule instead")
	case strings.Contains(msg, "not exist") || strings.Contains(msg, "cannot find"):
		return errors.New("the folder does not exist")
	}
	return err
}
