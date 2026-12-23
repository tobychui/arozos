package threadtime

import "errors"

/*
	Thread time

	Reads how much processor time one operating system thread has used, from
	any other thread. The AGI gateway locks each running script to its thread
	and watches that thread, which is the only way to tell how busy one
	script is: all of them run inside the ArozOS process.

		runtime.LockOSThread()
		th, err := threadtime.Current()
		...
		used, err := th.CPUTime() //from any goroutine, while the thread lives
		th.Close()
		runtime.UnlockOSThread()

	Linux and Windows are supported; elsewhere Current returns
	ErrUnsupported.
*/

// ErrUnsupported is returned where the time of a thread cannot be read
var ErrUnsupported = errors.New("threadtime: not available on this platform")
