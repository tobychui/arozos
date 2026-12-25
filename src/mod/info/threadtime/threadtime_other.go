//go:build !linux && !windows

package threadtime

import "time"

// Thread is an operating system thread; there is none to read here
type Thread struct{}

// Current always fails on this platform
func Current() (*Thread, error) { return nil, ErrUnsupported }

// CPUTime always fails on this platform
func (t *Thread) CPUTime() (time.Duration, error) { return 0, ErrUnsupported }

// Close does nothing on this platform
func (t *Thread) Close() {}
