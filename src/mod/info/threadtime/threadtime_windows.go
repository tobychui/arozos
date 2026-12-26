//go:build windows

package threadtime

import (
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetThreadTimes = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetThreadTimes")

// Thread is an operating system thread of this process
type Thread struct {
	handle windows.Handle
}

// Current returns the calling thread. Call runtime.LockOSThread first, or
// the goroutine may move to another one.
func Current() (*Thread, error) {
	if err := procGetThreadTimes.Find(); err != nil {
		return nil, err
	}
	h, err := windows.OpenThread(windows.THREAD_QUERY_LIMITED_INFORMATION, false, windows.GetCurrentThreadId())
	if err != nil {
		return nil, err
	}
	return &Thread{handle: h}, nil
}

// CPUTime is the processor time the thread has used since it was created
func (t *Thread) CPUTime() (time.Duration, error) {
	var created, exited, kernel, user windows.Filetime
	r, _, err := procGetThreadTimes.Call(uintptr(t.handle), uintptr(unsafe.Pointer(&created)), uintptr(unsafe.Pointer(&exited)),
		uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
	if r == 0 {
		return 0, err
	}
	//Durations, not dates: 100 ns units without the 1601 offset
	ticks := func(f windows.Filetime) int64 { return int64(f.HighDateTime)<<32 | int64(f.LowDateTime) }
	return time.Duration(ticks(kernel)+ticks(user)) * 100, nil
}

// Close releases the thread
func (t *Thread) Close() {
	if t.handle != 0 {
		windows.CloseHandle(t.handle)
		t.handle = 0
	}
}
