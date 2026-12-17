//go:build !linux && !windows

package smart

// runSmartctl and devicesOf are not written for this system yet.
func runSmartctl(bin, dev string) ([]byte, error) { return nil, ErrNoAnswer }

func devicesOf(path string) ([]string, error) { return nil, ErrNoDisk }
