//go:build !linux

package audio

import "errors"

// openPCSpeaker: the PC speaker is driven through a Linux console ioctl
func openPCSpeaker() (Speaker, error) {
	return nil, errors.New("the PC speaker is only supported on Linux")
}
