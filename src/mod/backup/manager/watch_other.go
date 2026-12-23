//go:build !(linux || windows || (darwin && cgo))

package manager

import "io"

// liveSupported tells that live jobs cannot run here.
const liveSupported = false

// watchFolder is not available here: without cgo macOS has only kqueue,
// which needs an open file for every file watched, and the other systems
// have no notifications notify supports well.
func watchFolder(dir string, changed func(string), lost func()) (io.Closer, error) {
	return nil, ErrLiveUnsupported
}
