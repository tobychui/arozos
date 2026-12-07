package downloader

import (
	"bytes"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

/*
	Test doubles: a host whose folders are directories under one temporary
	root ("user:/Download/" of alice is <root>/alice/Download).
*/

type fakeHost struct {
	root    string
	admin   bool
	network bool  //Folders behave like network drives (LocalPath "")
	quota   int64 //Bytes a user may still store, -1 for no limit

	mu      sync.Mutex
	notes   []string
	adopted []string
}

func newFakeHost(t *testing.T) *fakeHost {
	return &fakeHost{root: t.TempDir(), admin: true, quota: -1}
}

func (h *fakeHost) dirOf(username, vpath string) (string, error) {
	i := strings.Index(vpath, ":/")
	if i <= 0 {
		return "", errors.New("not a virtual path: " + vpath)
	}
	rel := strings.Trim(vpath[i+2:], "/")
	if strings.Contains(rel, "..") {
		return "", errors.New("invalid path")
	}
	return filepath.Join(h.root, username, filepath.FromSlash(rel)), nil
}

func (h *fakeHost) OpenFolder(username, vpath string) (Folder, error) {
	dir, err := h.dirOf(username, vpath)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}
	return &fakeFolder{h: h, dir: dir}, nil
}

func (h *fakeHost) IsAdmin(username string) bool { return h.admin }

func (h *fakeHost) Notify(username, title, message string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.notes = append(h.notes, username+": "+title+": "+message)
}

func (h *fakeHost) notifications() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.notes...)
}

type fakeFolder struct {
	h   *fakeHost
	dir string
}

func (f *fakeFolder) path(name string) string {
	return filepath.Join(f.dir, filepath.FromSlash(name))
}

func (f *fakeFolder) LocalPath() string {
	if f.h.network {
		return ""
	}
	return f.dir
}

func (f *fakeFolder) Exists(name string) bool {
	_, err := os.Stat(f.path(name))
	return err == nil
}

func (f *fakeFolder) Place(name, localFile string) error {
	target := f.path(name)
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	os.Remove(target)
	if err := os.Rename(localFile, target); err == nil {
		return nil
	}
	data, err := os.ReadFile(localFile)
	if err != nil {
		return err
	}
	if err := os.WriteFile(target, data, 0644); err != nil {
		return err
	}
	return os.Remove(localFile)
}

func (f *fakeFolder) Adopt(name string) {
	f.h.mu.Lock()
	defer f.h.mu.Unlock()
	f.h.adopted = append(f.h.adopted, name)
}

func (f *fakeFolder) Remove(name string) error {
	return os.RemoveAll(f.path(name))
}

func (f *fakeFolder) HaveSpace(size int64) bool {
	return f.h.quota < 0 || size <= f.h.quota
}

// newTestManager starts a manager on host whose retries come quickly.
func newTestManager(t *testing.T, host *fakeHost, dataDir string) *Manager {
	t.Helper()
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	m, err := NewManager(Options{DataDir: dataDir, Host: host})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	m.retryDelay = func(int) time.Duration { return 50 * time.Millisecond }
	t.Cleanup(m.Close)
	return m
}

// waitFor polls a task until cond holds, failing the test after timeout.
func waitFor(t *testing.T, m *Manager, owner, id string, timeout time.Duration, what string, cond func(TaskView) bool) TaskView {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var v TaskView
	var err error
	for time.Now().Before(deadline) {
		v, err = m.Get(owner, id)
		if err == nil && cond(v) {
			return v
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s: state %q phase %q error %q done %d/%d (get error %v)", what, v.State, v.Phase, v.Error, v.Done, v.Size, err)
	return v
}

func waitState(t *testing.T, m *Manager, owner, id string, states ...string) TaskView {
	t.Helper()
	return waitFor(t, m, owner, id, 30*time.Second, "state "+strings.Join(states, "/"), func(v TaskView) bool {
		for _, s := range states {
			if v.State == s {
				return true
			}
		}
		return false
	})
}

// waitGone waits for a file or folder to disappear; removing a download
// that is not running deletes its files in the background.
func waitGone(t *testing.T, path string, what string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Errorf("%s is still there: %s", what, path)
}

func randomBytes(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		t.Fatalf("random: %v", err)
	}
	return b
}

func assertFile(t *testing.T, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s: got %d bytes, want %d bytes (contents differ)", path, len(got), len(want))
	}
}
