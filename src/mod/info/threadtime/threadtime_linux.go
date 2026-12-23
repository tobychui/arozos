//go:build linux

package threadtime

import (
	"os"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// Thread is an operating system thread of this process
type Thread struct {
	schedstat string //nanoseconds on a processor, when the kernel keeps them
	stat      string //user and system time in clock ticks
}

// Current returns the calling thread. Call runtime.LockOSThread first, or
// the goroutine may move to another one.
func Current() (*Thread, error) {
	dir := filepath.Join("/proc", "self", "task", strconv.Itoa(unix.Gettid()))
	t := &Thread{schedstat: filepath.Join(dir, "schedstat"), stat: filepath.Join(dir, "stat")}
	if _, err := t.CPUTime(); err != nil {
		return nil, err
	}
	return t, nil
}

// CPUTime is the processor time the thread has used since it was created
func (t *Thread) CPUTime() (time.Duration, error) {
	if b, err := os.ReadFile(t.schedstat); err == nil {
		if d, err := parseSchedstat(string(b)); err == nil {
			return d, nil
		}
	}
	b, err := os.ReadFile(t.stat)
	if err != nil {
		return 0, err
	}
	return parseStat(string(b))
}

// Close does nothing: the files are opened for every reading
func (t *Thread) Close() {}
