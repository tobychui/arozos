//go:build linux || windows || (darwin && cgo)

package manager

import (
	"io"
	"path/filepath"
	"sync"

	"github.com/syncthing/notify"
)

// liveSupported tells that live jobs can run here.
const liveSupported = true

// watchBuffer is how many events wait for the manager. notify drops what
// does not fit, so a full buffer counts as lost events.
const watchBuffer = 1000

// watchFolder follows the changes below a local folder with the system's
// own change notifications: inotify on Linux, ReadDirectoryChangesW on
// Windows and FSEvents on macOS.
func watchFolder(dir string, changed func(string), lost func()) (io.Closer, error) {
	ch := make(chan notify.EventInfo, watchBuffer)
	if err := notify.Watch(filepath.Join(dir, "..."), ch, notify.All); err != nil {
		notify.Stop(ch)
		return nil, watchError(err)
	}
	w := &folderWatch{ch: ch, done: make(chan struct{})}
	go w.loop(changed, lost)
	return w, nil
}

type folderWatch struct {
	ch   chan notify.EventInfo
	done chan struct{}
	once sync.Once
}

func (w *folderWatch) loop(changed func(string), lost func()) {
	for {
		if len(w.ch) == cap(w.ch) {
		drain:
			for {
				select {
				case <-w.ch:
				default:
					break drain
				}
			}
			lost()
		}
		select {
		case <-w.done:
			return
		case ev := <-w.ch:
			changed(ev.Path())
		}
	}
}

func (w *folderWatch) Close() error {
	w.once.Do(func() {
		notify.Stop(w.ch)
		close(w.done)
	})
	return nil
}
