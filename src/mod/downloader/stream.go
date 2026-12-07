package downloader

import (
	"context"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	readBuffer      = 32 << 10
	stallTimeout    = 60 * time.Second
	checkpointEvery = 5 * time.Second
)

var errStalled = errors.New("The server stopped sending data")

// partialPath is where the unfinished file of a web / FTP / SFTP download
// is written: next to its final name on a local folder, in the staging
// folder otherwise.
func (j *job) partialPath(name string) (string, error) {
	if local := j.folder.LocalPath(); local != "" {
		j.update(func(t *Task) { t.Staged = false })
		return filepath.Join(local, filepath.FromSlash(name)) + ".part", nil
	}
	dir := j.m.stagingDir(j.id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	j.update(func(t *Task) { t.Staged = true })
	return filepath.Join(dir, path.Base(name)) + ".part", nil
}

// place moves a finished file into the destination folder, applying the
// conflict policy once more since a file of that name may have appeared
// while it downloaded.
func (j *job) place(partial string) error {
	j.rs.setPhase(PhaseMoving)
	t := j.snapshot()
	name := t.Name
	if j.folder.Exists(name) {
		if t.Conflict == ConflictOverwrite {
			if err := j.folder.Remove(name); err != nil {
				return permanent("Cannot replace " + name + ": " + err.Error())
			}
		} else {
			name = j.m.reserveName(j.id, t.Owner, t.Folder, j.folder, name, ConflictRename)
			j.update(func(t *Task) { t.Name = name })
		}
	}
	if err := j.folder.Place(name, partial); err != nil {
		return permanent("Cannot save " + name + ": " + err.Error())
	}
	os.RemoveAll(j.m.stagingDir(j.id))
	return nil
}

// verify checks the finished file against the checksum the user gave.
func (j *job) verify(partial string) error {
	t := j.snapshot()
	if t.Checksum == "" {
		return nil
	}
	j.rs.setPhase(PhaseVerifying)
	ok, got, err := checksumFile(partial, t.Checksum)
	if err != nil {
		return err
	}
	j.update(func(t *Task) { t.ChecksumOK = &ok })
	if !ok {
		algo := strings.ToUpper(strings.SplitN(t.Checksum, ":", 2)[0])
		return permanent("The " + algo + " checksum does not match: the file is " + got)
	}
	return nil
}

// streamCopy writes r into f from offset until r ends, keeping the task's
// progress up to date, waiting on the speed limits and giving up when the
// server stops sending. closeSource unblocks a read in progress; it is
// called when ctx ends or the transfer stalls. It returns the new offset.
func (j *job) streamCopy(ctx context.Context, r io.Reader, closeSource func(), f *os.File, offset int64, bufSize int) (int64, error) {
	if bufSize <= 0 {
		bufSize = readBuffer
	}
	var once sync.Once
	var stalled atomic.Bool
	closeOnce := func() { once.Do(closeSource) }
	timer := time.AfterFunc(stallTimeout, func() {
		stalled.Store(true)
		closeOnce()
	})
	defer timer.Stop()
	stop := context.AfterFunc(ctx, closeOnce)
	defer stop()

	lims := j.m.limiters(j.task.Owner)
	buf := make([]byte, bufSize)
	lastCheckpoint := time.Now()
	pos := offset
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			timer.Reset(stallTimeout)
			if err := waitLimit(ctx, lims, n); err != nil {
				return pos, err
			}
			if _, err := f.WriteAt(buf[:n], pos); err != nil {
				return pos, permanent("Cannot write the file: " + err.Error())
			}
			pos += int64(n)
			j.rs.done.Store(pos)
			if time.Since(lastCheckpoint) > checkpointEvery {
				lastCheckpoint = time.Now()
				f.Sync()
				done := pos
				j.update(func(t *Task) { t.Done = done })
			}
		}
		if readErr == io.EOF {
			return pos, nil
		}
		if readErr != nil {
			if ctx.Err() != nil {
				return pos, ctx.Err()
			}
			if stalled.Load() {
				return pos, errStalled
			}
			return pos, readErr
		}
	}
}

// openPartial opens (or creates) the unfinished file. With truncate it
// starts empty and, when size is known, is extended to it.
func openPartial(p string, truncate bool, size int64) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(p), 0775); err != nil {
		return nil, permanent("Cannot create the folder: " + err.Error())
	}
	flags := os.O_RDWR | os.O_CREATE
	if truncate {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(p, flags, 0664)
	if err != nil {
		return nil, permanent("Cannot create the file: " + err.Error())
	}
	if truncate && size > 0 {
		if err := f.Truncate(size); err != nil {
			f.Close()
			return nil, permanent("There is not enough space for this file: " + err.Error())
		}
	}
	return f, nil
}

// fileSize returns the size of a file, -1 when it does not exist.
func fileSize(p string) int64 {
	info, err := os.Stat(p)
	if err != nil || info.IsDir() {
		return -1
	}
	return info.Size()
}
