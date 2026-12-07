package downloader

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fileServer serves one file with range support (http.ServeContent), or
// without when ranges is false, slowed down by delay per 16 KB.
type fileServer struct {
	*httptest.Server
	mu        sync.Mutex
	content   []byte
	etag      string
	ranges    bool
	chunked   bool //No Content-Length (only without ranges)
	delay     atomic.Int64
	failFirst atomic.Int32 //Answer this many requests with 503 first
	status    atomic.Int32 //Answer every request with this status when set
	headers   []string     //Range header of every request
	extra     map[string]string
}

func newFileServer(t *testing.T, content []byte, ranges bool) *fileServer {
	fs := &fileServer{content: content, etag: `"v1"`, ranges: ranges}
	fs.Server = httptest.NewServer(http.HandlerFunc(fs.serve))
	t.Cleanup(fs.Close)
	return fs
}

func (fs *fileServer) setContent(content []byte, etag string) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.content = content
	fs.etag = etag
}

func (fs *fileServer) rangeHeaders() []string {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	return append([]string(nil), fs.headers...)
}

func (fs *fileServer) serve(w http.ResponseWriter, r *http.Request) {
	fs.mu.Lock()
	fs.headers = append(fs.headers, r.Header.Get("Range"))
	content, etag := fs.content, fs.etag
	for k, v := range fs.extra {
		w.Header().Set(k, v)
	}
	fs.mu.Unlock()
	if code := fs.status.Load(); code != 0 {
		http.Error(w, "no", int(code))
		return
	}
	if fs.failFirst.Add(-1) >= 0 {
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	tw := &throttledWriter{ResponseWriter: w, delay: time.Duration(fs.delay.Load())}
	if !fs.ranges {
		w.Header().Set("Content-Type", "application/octet-stream")
		if !fs.chunked {
			w.Header().Set("Content-Length", strconv.Itoa(len(content)))
		}
		w.WriteHeader(http.StatusOK)
		tw.Write(content)
		return
	}
	w.Header().Set("ETag", etag)
	http.ServeContent(tw, r, "", time.Unix(1700000000, 0), bytes.NewReader(content))
}

type throttledWriter struct {
	http.ResponseWriter
	delay time.Duration
}

func (w *throttledWriter) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		n := len(p)
		if n > 16<<10 {
			n = 16 << 10
		}
		m, err := w.ResponseWriter.Write(p[:n])
		written += m
		if err != nil {
			return written, err
		}
		if f, ok := w.ResponseWriter.(http.Flusher); ok {
			f.Flush()
		}
		p = p[n:]
		if w.delay > 0 {
			time.Sleep(w.delay)
		}
	}
	return written, nil
}

func downloadDir(h *fakeHost, user string) string {
	return filepath.Join(h.root, user, "Download")
}

func TestHTTPMultipleConnections(t *testing.T) {
	content := randomBytes(t, 3<<20+123)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(4 * time.Millisecond))
	host := newFakeHost(t)
	m := newTestManager(t, host, "")

	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/files/data.bin", Connections: 4})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if task.Name != "data.bin" || task.Folder != "user:/Download/" || task.Kind != KindHTTP {
		t.Fatalf("unexpected task %+v", task)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("download failed: %s", v.Error)
	}
	assertFile(t, filepath.Join(downloadDir(host, "alice"), "data.bin"), content)
	if v.Size != int64(len(content)) || v.Done != v.Size || v.Progress != 100 || !v.Resumable {
		t.Errorf("finished view: size %d done %d progress %v resumable %v", v.Size, v.Done, v.Progress, v.Resumable)
	}
	if n := len(fs.rangeHeaders()); n < 2 {
		t.Errorf("the server saw %d request(s), want several connections", n)
	}
	if _, err := os.Stat(filepath.Join(downloadDir(host, "alice"), "data.bin.part")); !os.IsNotExist(err) {
		t.Errorf("the .part file is still there: %v", err)
	}
	notes := host.notifications()
	if len(notes) != 1 || !strings.Contains(notes[0], "Download finished") {
		t.Errorf("notifications = %v", notes)
	}
	//Another user never sees it
	if _, err := m.Get("bob", task.ID); err != ErrNotFound {
		t.Errorf("bob can see alice's download: %v", err)
	}
	if list := m.List("bob"); len(list) != 0 {
		t.Errorf("bob's list = %v", list)
	}
}

func TestHTTPWithoutRanges(t *testing.T) {
	tests := []struct {
		name    string
		chunked bool
	}{
		{"content length", false},
		{"chunked", true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			content := randomBytes(t, 700<<10)
			fs := newFileServer(t, content, false)
			fs.chunked = tc.chunked
			host := newFakeHost(t)
			m := newTestManager(t, host, "")
			task, err := m.Add("alice", AddRequest{URL: fs.URL + "/plain.bin", Connections: 8})
			if err != nil {
				t.Fatalf("Add: %v", err)
			}
			v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
			if v.State != StateCompleted {
				t.Fatalf("download failed: %s", v.Error)
			}
			if v.Resumable {
				t.Errorf("a server without ranges was taken as resumable")
			}
			if v.Size != int64(len(content)) {
				t.Errorf("size %d, want %d", v.Size, len(content))
			}
			if n := len(fs.rangeHeaders()); n != 1 {
				t.Errorf("%d requests, want 1", n)
			}
			assertFile(t, filepath.Join(downloadDir(host, "alice"), "plain.bin"), content)
		})
	}
}

// pauseHalfway starts a slow download and pauses it after some progress.
func pauseHalfway(t *testing.T, m *Manager, fs *fileServer, conns int) TaskView {
	t.Helper()
	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/big.bin", Connections: conns})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	waitFor(t, m, "alice", task.ID, 20*time.Second, "some progress", func(v TaskView) bool {
		return v.Done > 300<<10
	})
	if err := m.Pause("alice", task.ID); err != nil {
		t.Fatalf("Pause: %v", err)
	}
	v := waitState(t, m, "alice", task.ID, StatePaused)
	if v.Done <= 0 || v.Done >= v.Size {
		t.Fatalf("paused at %d of %d", v.Done, v.Size)
	}
	return v
}

func noRestartFromZero(t *testing.T, headers []string) {
	t.Helper()
	for _, h := range headers {
		if h == "bytes=0-" || h == "" {
			t.Fatalf("the download started over after resuming: ranges %v", headers)
		}
	}
}

func TestHTTPPauseAndResume(t *testing.T) {
	content := randomBytes(t, 2<<20)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(15 * time.Millisecond))
	host := newFakeHost(t)
	m := newTestManager(t, host, "")

	v := pauseHalfway(t, m, fs, 2)
	part := filepath.Join(downloadDir(host, "alice"), "big.bin.part")
	if fileSize(part) != int64(len(content)) {
		t.Fatalf(".part file is %d bytes, want it allocated to %d", fileSize(part), len(content))
	}
	before := len(fs.rangeHeaders())
	fs.delay.Store(0)
	if err := m.Resume("alice", v.ID); err != nil {
		t.Fatalf("Resume: %v", err)
	}
	v = waitState(t, m, "alice", v.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("download failed: %s", v.Error)
	}
	noRestartFromZero(t, fs.rangeHeaders()[before:])
	assertFile(t, filepath.Join(downloadDir(host, "alice"), "big.bin"), content)
}

func TestHTTPContinuesAfterRestart(t *testing.T) {
	content := randomBytes(t, 2<<20)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(15 * time.Millisecond))
	host := newFakeHost(t)
	dataDir := t.TempDir()
	m, err := NewManager(Options{DataDir: dataDir, Host: host})
	if err != nil {
		t.Fatal(err)
	}
	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/big.bin", Connections: 3})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	waitFor(t, m, "alice", task.ID, 20*time.Second, "some progress", func(v TaskView) bool { return v.Done > 300<<10 })
	m.Close()
	before := len(fs.rangeHeaders())
	fs.delay.Store(0)

	m2 := newTestManager(t, host, dataDir)
	v := waitState(t, m2, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("download failed after restart: %s", v.Error)
	}
	noRestartFromZero(t, fs.rangeHeaders()[before:])
	assertFile(t, filepath.Join(downloadDir(host, "alice"), "big.bin"), content)
}

func TestHTTPRemoteFileChanged(t *testing.T) {
	content := randomBytes(t, 2<<20)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(15 * time.Millisecond))
	host := newFakeHost(t)
	m := newTestManager(t, host, "")

	v := pauseHalfway(t, m, fs, 2)
	changed := randomBytes(t, 1<<20+77)
	fs.setContent(changed, `"v2"`)
	fs.delay.Store(0)
	if err := m.Resume("alice", v.ID); err != nil {
		t.Fatalf("Resume: %v", err)
	}
	v = waitState(t, m, "alice", v.ID, StateCompleted, StateFailed)
	if v.State != StateCompleted {
		t.Fatalf("download failed: %s", v.Error)
	}
	assertFile(t, filepath.Join(downloadDir(host, "alice"), "big.bin"), changed)
}

func TestHTTPRetriesAndFailures(t *testing.T) {
	t.Run("retry after 503", func(t *testing.T) {
		content := randomBytes(t, 64<<10)
		fs := newFileServer(t, content, true)
		fs.failFirst.Store(2)
		host := newFakeHost(t)
		m := newTestManager(t, host, "")
		task, err := m.Add("alice", AddRequest{URL: fs.URL + "/r.bin"})
		if err != nil {
			t.Fatal(err)
		}
		v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
		if v.State != StateCompleted {
			t.Fatalf("download failed: %s", v.Error)
		}
		assertFile(t, filepath.Join(downloadDir(host, "alice"), "r.bin"), content)
	})
	t.Run("404 is final", func(t *testing.T) {
		fs := newFileServer(t, nil, true)
		fs.status.Store(http.StatusNotFound)
		host := newFakeHost(t)
		m := newTestManager(t, host, "")
		task, err := m.Add("alice", AddRequest{URL: fs.URL + "/missing.bin"})
		if err != nil {
			t.Fatal(err)
		}
		v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
		if v.State != StateFailed || !strings.Contains(v.Error, "404") {
			t.Fatalf("state %s error %q, want failed with 404", v.State, v.Error)
		}
		if n := len(fs.rangeHeaders()); n != 1 {
			t.Errorf("a 404 was retried: %d requests", n)
		}
		notes := host.notifications()
		if len(notes) != 1 || !strings.Contains(notes[0], "Download failed") {
			t.Errorf("notifications = %v", notes)
		}
	})
	t.Run("retries run out", func(t *testing.T) {
		fs := newFileServer(t, nil, true)
		fs.status.Store(http.StatusBadGateway)
		host := newFakeHost(t)
		m := newTestManager(t, host, "")
		us := m.UserSettings("alice")
		us.AutoRetry = 2
		us.Notify = false
		if _, err := m.SetUserSettings("alice", us); err != nil {
			t.Fatal(err)
		}
		task, err := m.Add("alice", AddRequest{URL: fs.URL + "/down.bin"})
		if err != nil {
			t.Fatal(err)
		}
		v := waitState(t, m, "alice", task.ID, StateFailed)
		if n := len(fs.rangeHeaders()); n != 3 {
			t.Errorf("%d requests, want 1 + 2 retries", n)
		}
		if v.Attempts != 3 {
			t.Errorf("attempts %d, want 3", v.Attempts)
		}
		if len(host.notifications()) != 0 {
			t.Errorf("notified although notifications are off")
		}
		//Retry by hand
		fs.status.Store(0)
		fs.setContent([]byte("back"), `"v9"`)
		if err := m.Resume("alice", task.ID); err != nil {
			t.Fatal(err)
		}
		if v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed); v.State != StateCompleted {
			t.Fatalf("manual retry failed: %s", v.Error)
		}
	})
}

func TestHTTPChecksum(t *testing.T) {
	content := randomBytes(t, 200<<10)
	sum := sha256.Sum256(content)
	good := hex.EncodeToString(sum[:])
	tests := []struct {
		name     string
		checksum string
		wantOK   bool
	}{
		{"matching", "sha256:" + good, true},
		{"bare digest", strings.ToUpper(good), true},
		{"wrong", "sha256:" + strings.Repeat("0", 64), false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFileServer(t, content, true)
			host := newFakeHost(t)
			m := newTestManager(t, host, "")
			task, err := m.Add("alice", AddRequest{URL: fs.URL + "/sum.bin", Checksum: tc.checksum})
			if err != nil {
				t.Fatalf("Add: %v", err)
			}
			v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
			final := filepath.Join(downloadDir(host, "alice"), "sum.bin")
			if tc.wantOK {
				if v.State != StateCompleted || v.ChecksumOK == nil || !*v.ChecksumOK {
					t.Fatalf("state %s error %q checksumOk %v", v.State, v.Error, v.ChecksumOK)
				}
				assertFile(t, final, content)
				return
			}
			if v.State != StateFailed || !strings.Contains(v.Error, "checksum") || v.ChecksumOK == nil || *v.ChecksumOK {
				t.Fatalf("state %s error %q, want a checksum failure", v.State, v.Error)
			}
			if _, err := os.Stat(final); !os.IsNotExist(err) {
				t.Fatalf("a file that failed its checksum was saved")
			}
			if n := len(fs.rangeHeaders()); n != 1 {
				t.Errorf("a checksum failure was retried: %d requests", n)
			}
		})
	}
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	if _, err := m.Add("alice", AddRequest{URL: "https://example.com/a", Checksum: "sha256:abc"}); err == nil {
		t.Errorf("an invalid checksum was accepted")
	}
}

func TestHTTPNameConflicts(t *testing.T) {
	content := randomBytes(t, 50<<10)
	fs := newFileServer(t, content, true)
	t.Run("rename", func(t *testing.T) {
		host := newFakeHost(t)
		dir := downloadDir(host, "alice")
		os.MkdirAll(dir, 0755)
		os.WriteFile(filepath.Join(dir, "same.bin"), []byte("old"), 0644)
		m := newTestManager(t, host, "")
		a, err := m.Add("alice", AddRequest{URL: fs.URL + "/same.bin", Paused: true})
		if err != nil {
			t.Fatal(err)
		}
		b, err := m.Add("alice", AddRequest{URL: fs.URL + "/same.bin", Paused: true})
		if err != nil {
			t.Fatal(err)
		}
		if a.Name != "same (1).bin" || b.Name != "same (2).bin" {
			t.Fatalf("names %q and %q, want same (1).bin and same (2).bin", a.Name, b.Name)
		}
		m.ResumeAll("alice")
		waitState(t, m, "alice", a.ID, StateCompleted)
		waitState(t, m, "alice", b.ID, StateCompleted)
		assertFile(t, filepath.Join(dir, "same.bin"), []byte("old"))
		assertFile(t, filepath.Join(dir, "same (1).bin"), content)
		assertFile(t, filepath.Join(dir, "same (2).bin"), content)
	})
	t.Run("overwrite", func(t *testing.T) {
		host := newFakeHost(t)
		dir := downloadDir(host, "alice")
		os.MkdirAll(dir, 0755)
		os.WriteFile(filepath.Join(dir, "same.bin"), []byte("old"), 0644)
		m := newTestManager(t, host, "")
		a, err := m.Add("alice", AddRequest{URL: fs.URL + "/same.bin", Conflict: ConflictOverwrite})
		if err != nil {
			t.Fatal(err)
		}
		if a.Name != "same.bin" {
			t.Fatalf("name %q, want same.bin", a.Name)
		}
		waitState(t, m, "alice", a.ID, StateCompleted)
		assertFile(t, filepath.Join(dir, "same.bin"), content)
	})
	t.Run("chosen name and folder", func(t *testing.T) {
		host := newFakeHost(t)
		m := newTestManager(t, host, "")
		a, err := m.Add("alice", AddRequest{URL: fs.URL + "/same.bin", Name: "my/../renamed.dat", Folder: "user:/Stuff/Inner"})
		if err != nil {
			t.Fatal(err)
		}
		if a.Name != "my_.._renamed.dat" || a.Folder != "user:/Stuff/Inner/" {
			t.Fatalf("name %q folder %q", a.Name, a.Folder)
		}
		waitState(t, m, "alice", a.ID, StateCompleted)
		assertFile(t, filepath.Join(host.root, "alice", "Stuff", "Inner", "my_.._renamed.dat"), content)
	})
	t.Run("name from the server", func(t *testing.T) {
		srv := newFileServer(t, content, true)
		srv.extra = map[string]string{"Content-Disposition": `attachment; filename="Server Name.zip"`}
		host := newFakeHost(t)
		m := newTestManager(t, host, "")
		a, err := m.Add("alice", AddRequest{URL: srv.URL + "/get?id=5"})
		if err != nil {
			t.Fatal(err)
		}
		v := waitState(t, m, "alice", a.ID, StateCompleted)
		if v.Name != "Server Name.zip" {
			t.Fatalf("name %q, want the server's", v.Name)
		}
		assertFile(t, filepath.Join(downloadDir(host, "alice"), "Server Name.zip"), content)
	})
}

func TestHTTPLocalNetworkBlockedForUsers(t *testing.T) {
	fs := newFileServer(t, []byte("secret"), true)
	host := newFakeHost(t)
	host.admin = false
	m := newTestManager(t, host, "")
	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/secret.txt"})
	if err != nil {
		t.Fatal(err)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateFailed || !strings.Contains(v.Error, "local network") {
		t.Fatalf("state %s error %q, want blocked", v.State, v.Error)
	}
	if n := len(fs.rangeHeaders()); n != 0 {
		t.Fatalf("the local server was reached %d times", n)
	}
	if _, err := m.Probe(context.Background(), "alice", AddRequest{URL: fs.URL + "/secret.txt"}); err == nil || !strings.Contains(err.Error(), "local network") {
		t.Fatalf("probe: %v, want blocked", err)
	}
}

func TestHTTPNetworkDriveIsStaged(t *testing.T) {
	content := randomBytes(t, 300<<10)
	fs := newFileServer(t, content, true)
	host := newFakeHost(t)
	host.network = true
	dataDir := t.TempDir()
	m := newTestManager(t, host, dataDir)
	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/net.bin"})
	if err != nil {
		t.Fatal(err)
	}
	if v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed); v.State != StateCompleted {
		t.Fatalf("download failed: %s", v.Error)
	}
	assertFile(t, filepath.Join(downloadDir(host, "alice"), "net.bin"), content)
	if _, err := os.Stat(filepath.Join(dataDir, "staging", task.ID)); !os.IsNotExist(err) {
		t.Errorf("the staging folder was not cleaned up: %v", err)
	}
}

func TestHTTPQuota(t *testing.T) {
	fs := newFileServer(t, randomBytes(t, 10<<10), true)
	host := newFakeHost(t)
	host.quota = 1000
	m := newTestManager(t, host, "")
	task, err := m.Add("alice", AddRequest{URL: fs.URL + "/big.bin"})
	if err != nil {
		t.Fatal(err)
	}
	v := waitState(t, m, "alice", task.ID, StateCompleted, StateFailed)
	if v.State != StateFailed || !strings.Contains(v.Error, "space") {
		t.Fatalf("state %s error %q, want a quota failure", v.State, v.Error)
	}
}

func TestSchedulerLimits(t *testing.T) {
	content := randomBytes(t, 256<<10)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(20 * time.Millisecond))
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	us := m.UserSettings("alice")
	us.MaxActive = 2
	if _, err := m.SetUserSettings("alice", us); err != nil {
		t.Fatal(err)
	}
	srv := m.ServerSettings()
	srv.MaxActive = 3
	if _, err := m.SetServerSettings(srv); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, user := range []string{"alice", "alice", "alice", "alice", "bob", "bob"} {
		task, err := m.Add(user, AddRequest{URL: fs.URL + "/f.bin", Connections: 1})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, task.ID)
	}
	deadline := time.Now().Add(60 * time.Second)
	maxAlice, maxAll := 0, 0
	for time.Now().Before(deadline) {
		running := map[string]int{}
		done := 0
		for _, user := range []string{"alice", "bob"} {
			for _, v := range m.List(user) {
				switch v.State {
				case StateRunning:
					running[user]++
				case StateCompleted:
					done++
				case StateFailed:
					t.Fatalf("%s failed: %s", v.ID, v.Error)
				}
			}
		}
		if running["alice"] > maxAlice {
			maxAlice = running["alice"]
		}
		if all := running["alice"] + running["bob"]; all > maxAll {
			maxAll = all
		}
		if done == len(ids) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if maxAlice > 2 {
		t.Errorf("alice ran %d downloads at once, her limit is 2", maxAlice)
	}
	if maxAll > 3 {
		t.Errorf("%d downloads ran at once, the server limit is 3", maxAll)
	}
	if maxAll < 2 {
		t.Errorf("downloads did not run in parallel (at most %d)", maxAll)
	}
	stats := m.Stats("alice")
	if stats.Total != 4 || stats.Active != 0 || stats.Queued != 0 {
		t.Errorf("stats %+v", stats)
	}
}

func TestRemoveAndClear(t *testing.T) {
	content := randomBytes(t, 1<<20)
	fs := newFileServer(t, content, true)
	fs.delay.Store(int64(20 * time.Millisecond))
	host := newFakeHost(t)
	dataDir := t.TempDir()
	m := newTestManager(t, host, dataDir)
	dir := downloadDir(host, "alice")

	running, err := m.Add("alice", AddRequest{URL: fs.URL + "/running.bin"})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, m, "alice", running.ID, 20*time.Second, "progress", func(v TaskView) bool { return v.Done > 0 })
	if err := m.Remove("bob", running.ID, true); err != ErrNotFound {
		t.Fatalf("bob removed alice's download: %v", err)
	}
	if err := m.Remove("alice", running.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Get("alice", running.ID); err != ErrNotFound {
		t.Fatalf("removed download still listed: %v", err)
	}
	waitGone(t, filepath.Join(dir, "running.bin.part"), "the .part file of a removed download")
	if _, err := os.Stat(filepath.Join(dataDir, "tasks", running.ID+".json")); !os.IsNotExist(err) {
		t.Errorf("the task file of a removed download is still there")
	}

	fs.delay.Store(0)
	keep, _ := m.Add("alice", AddRequest{URL: fs.URL + "/keep.bin"})
	drop, _ := m.Add("alice", AddRequest{URL: fs.URL + "/drop.bin"})
	waitState(t, m, "alice", keep.ID, StateCompleted)
	waitState(t, m, "alice", drop.ID, StateCompleted)
	if err := m.Remove("alice", drop.ID, true); err != nil {
		t.Fatal(err)
	}
	waitGone(t, filepath.Join(dir, "drop.bin"), "the file of a download removed with its files")
	if n := m.Clear("alice", "completed"); n != 1 {
		t.Errorf("Clear removed %d, want 1", n)
	}
	assertFile(t, filepath.Join(dir, "keep.bin"), content)
	if len(m.List("alice")) != 0 {
		t.Errorf("list not empty after clear: %v", m.List("alice"))
	}
}

func TestSettingsPersist(t *testing.T) {
	host := newFakeHost(t)
	dataDir := t.TempDir()
	m, err := NewManager(Options{DataDir: dataDir, Host: host})
	if err != nil {
		t.Fatal(err)
	}
	us := m.UserSettings("alice")
	us.Folder = "user:/Films"
	us.MaxActive = 5
	us.SpeedLimit = 1 << 20
	if _, err := m.SetUserSettings("alice", us); err != nil {
		t.Fatal(err)
	}
	srv := m.ServerSettings()
	srv.MaxConnections = 4
	srv.TorrentEnabled = false
	if _, err := m.SetServerSettings(srv); err != nil {
		t.Fatal(err)
	}
	paused, err := m.Add("alice", AddRequest{URL: "https://example.com/later.iso", Paused: true, Connections: 30})
	if err != nil {
		t.Fatal(err)
	}
	if paused.Folder != "user:/Films/" {
		t.Errorf("default folder not used: %q", paused.Folder)
	}
	m.Close()

	m2 := newTestManager(t, host, dataDir)
	got := m2.UserSettings("alice")
	if got.Folder != "user:/Films/" || got.MaxActive != 5 || got.SpeedLimit != 1<<20 {
		t.Errorf("user settings after restart: %+v", got)
	}
	if s := m2.ServerSettings(); s.MaxConnections != 4 || s.TorrentEnabled {
		t.Errorf("server settings after restart: %+v", s)
	}
	if m2.UserSettings("bob").Folder != DefaultUserSettings().Folder {
		t.Errorf("bob got alice's settings")
	}
	v, err := m2.Get("alice", paused.ID)
	if err != nil {
		t.Fatal(err)
	}
	if v.State != StatePaused || v.URL != "https://example.com/later.iso" {
		t.Errorf("task after restart: %+v", v)
	}
	if v.Connections > 4 {
		t.Errorf("connections %d above the server cap of 4", v.Connections)
	}
	if _, err := m2.Add("alice", AddRequest{URL: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"}); err == nil {
		t.Errorf("a magnet link was accepted with torrents turned off")
	}
}

func TestProbeHTTP(t *testing.T) {
	content := randomBytes(t, 12345)
	fs := newFileServer(t, content, true)
	fs.extra = map[string]string{"Content-Disposition": `attachment; filename="probe.iso"`}
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	res, err := m.Probe(context.Background(), "alice", AddRequest{URL: fs.URL + "/x"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Kind != KindHTTP || res.Name != "probe.iso" || res.Size != int64(len(content)) || !res.Resumable {
		t.Fatalf("probe = %+v", res)
	}
	if len(m.List("alice")) != 0 {
		t.Fatalf("probing created a download")
	}
}

func TestAddValidation(t *testing.T) {
	host := newFakeHost(t)
	m := newTestManager(t, host, "")
	tests := []AddRequest{
		{URL: ""},
		{URL: "file:///etc/passwd"},
		{URL: "https://example.com/a", Headers: map[string]string{"X": "a\nb"}},
		{URL: "https://example.com/a", Folder: "nowhere"},
		{URL: "magnet:?dn=no-hash"},
		{Torrent: []byte("not a torrent")},
	}
	for _, req := range tests {
		if _, err := m.Add("alice", req); err == nil {
			t.Errorf("Add(%+v) was accepted", req)
		}
	}
	if len(m.List("alice")) != 0 {
		t.Errorf("failed adds left tasks behind: %v", m.List("alice"))
	}
}
