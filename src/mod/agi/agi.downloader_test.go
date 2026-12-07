package agi

import (
	"bytes"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/downloader"
)

// dlTestHost saves downloads of "test:/..." folders under root, the test
// user's drive. admin decides whether the user may reach the local network,
// where the test server runs.
type dlTestHost struct {
	root  string
	admin bool
}

func (h *dlTestHost) IsAdmin(username string) bool { return h.admin }

func (h *dlTestHost) Notify(username, title, message string) {}

func (h *dlTestHost) OpenFolder(username, vpath string) (downloader.Folder, error) {
	rel := strings.TrimPrefix(vpath, "test:/")
	dir := filepath.Join(h.root, filepath.FromSlash(rel))
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}
	return &dlTestFolder{dir: dir}, nil
}

type dlTestFolder struct {
	mu  sync.Mutex
	dir string
}

func (f *dlTestFolder) LocalPath() string { return f.dir }
func (f *dlTestFolder) path(name string) string {
	return filepath.Join(f.dir, filepath.FromSlash(name))
}
func (f *dlTestFolder) Exists(name string) bool {
	_, err := os.Stat(f.path(name))
	return err == nil
}
func (f *dlTestFolder) Place(name, localFile string) error {
	os.MkdirAll(filepath.Dir(f.path(name)), 0755)
	return os.Rename(localFile, f.path(name))
}
func (f *dlTestFolder) Adopt(name string)         {}
func (f *dlTestFolder) Remove(name string) error  { return os.RemoveAll(f.path(name)) }
func (f *dlTestFolder) HaveSpace(size int64) bool { return true }

// newDownloaderTestVM returns a VM with the downloader library for the
// test user (drive test:/), the user's drive folder and a file server.
func newDownloaderTestVM(t *testing.T, admin bool) (*otto.Otto, string, *httptest.Server, []byte) {
	t.Helper()
	u, dir := newFsTestUser(t)
	m, err := downloader.NewManager(downloader.Options{
		DataDir: t.TempDir(),
		Host:    &dlTestHost{root: dir, admin: admin},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(m.Close)

	content := make([]byte, 200<<10)
	rand.Read(content)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "file.bin", time.Unix(1700000000, 0), bytes.NewReader(content))
	}))
	t.Cleanup(srv.Close)

	g := minimalGateway()
	g.Option.DownloadManager = m
	vm := otto.New()
	g.injectDownloaderFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm, dir, srv, content
}

func runString(t *testing.T, vm *otto.Otto, script string) string {
	t.Helper()
	val, err := vm.Run(script)
	if err != nil {
		t.Fatalf("%s: %v", script, err)
	}
	s, _ := val.ToString()
	return s
}

func TestDownloaderLibObjectExposed(t *testing.T) {
	vm, _, _, _ := newDownloaderTestVM(t, false)
	fns := []string{"add", "probe", "list", "get", "pause", "resume", "retry", "stopSeeding", "remove",
		"move", "setFiles", "pauseAll", "resumeAll", "clear", "settings", "saveSettings", "saveServerSettings"}
	for _, fn := range fns {
		if got := runString(t, vm, `typeof downloader.`+fn); got != "function" {
			t.Errorf("downloader.%s is %q, want a function", fn, got)
		}
	}
}

func TestDownloaderLibDownload(t *testing.T) {
	vm, dir, srv, content := newDownloaderTestVM(t, true)
	id := runString(t, vm, `var task = downloader.add({url: "`+srv.URL+`/file.bin", folder: "test:/dl/", connections: 4}); task.id`)
	if id == "" || id == "undefined" {
		t.Fatalf("add returned no id")
	}
	if state := waitDownload(t, vm, id); state != downloader.StateCompleted {
		t.Fatalf("download ended as %q: %s", state, runString(t, vm, `downloader.get("`+id+`").error`))
	}
	got, err := os.ReadFile(filepath.Join(dir, "dl", "file.bin"))
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("downloaded file wrong (err %v, %d bytes of %d)", err, len(got), len(content))
	}
	if n := runString(t, vm, `downloader.list().tasks.length`); n != "1" {
		t.Errorf("list has %s tasks, want 1", n)
	}
	if n := runString(t, vm, `downloader.clear("completed")`); n != "1" {
		t.Errorf("clear removed %s, want 1", n)
	}
	if _, err := os.Stat(filepath.Join(dir, "dl", "file.bin")); err != nil {
		t.Errorf("clear deleted the finished file: %v", err)
	}
}

func TestDownloaderLibProbe(t *testing.T) {
	vm, _, srv, content := newDownloaderTestVM(t, true)
	got := runString(t, vm, `var p = downloader.probe("`+srv.URL+`/file.bin"); p.kind + " " + p.name + " " + p.size + " " + p.resumable`)
	want := "http file.bin " + strconv.Itoa(len(content)) + " true"
	if got != want {
		t.Errorf("probe = %q, want %q", got, want)
	}
}

// waitDownload polls a download until it completes or fails
func waitDownload(t *testing.T, vm *otto.Otto, id string) string {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	state := ""
	for time.Now().Before(deadline) {
		state = runString(t, vm, `downloader.get("`+id+`").state`)
		if state == downloader.StateCompleted || state == downloader.StateFailed {
			return state
		}
		time.Sleep(50 * time.Millisecond)
	}
	return state
}

// A user who is not an administrator cannot reach the local network: probe
// throws, and a download added anyway fails without retrying
func TestDownloaderLibLocalNetworkBlocked(t *testing.T) {
	vm, dir, srv, _ := newDownloaderTestVM(t, false)
	got := runString(t, vm, `var r = "no error"; try { downloader.probe("`+srv.URL+`/file.bin"); } catch (e) { r = e.name + ": " + e.message; } r;`)
	if !strings.HasPrefix(got, errNameDownloader+": ") || !strings.Contains(got, "local network") {
		t.Errorf("probe of a LAN link by a non-admin: %s", got)
	}
	id := runString(t, vm, `downloader.add({url: "`+srv.URL+`/file.bin", folder: "test:/dl/"}).id`)
	if state := waitDownload(t, vm, id); state != downloader.StateFailed {
		t.Fatalf("download from the LAN ended as %q, want failed", state)
	}
	if msg := runString(t, vm, `downloader.get("`+id+`").error`); !strings.Contains(msg, "local network") {
		t.Errorf("error %q does not say why", msg)
	}
	if _, err := os.Stat(filepath.Join(dir, "dl", "file.bin")); err == nil {
		t.Errorf("the blocked file was downloaded")
	}
}

// Failures throw named errors a script can catch
func TestDownloaderLibErrors(t *testing.T) {
	vm, _, _, _ := newDownloaderTestVM(t, false)
	cases := []struct {
		name string
		call string
		want string
	}{
		{"no link", `downloader.add({})`, errNameDownloader},
		{"bad scheme", `downloader.add({url: "gopher://example.com/x"})`, errNameDownloader},
		{"folder not writable", `downloader.add({url: "https://example.com/a.zip", folder: "nosuchdrive:/x/"})`, errNamePermission},
		{"unknown id", `downloader.get("nope")`, errNameDownloader},
		{"bad clear", `downloader.clear("everything")`, errNameDownloader},
		{"bad torrent data", `downloader.add({torrent: "%%%"})`, errNameDownloader},
		{"server settings for a non-admin", `downloader.saveServerSettings({maxActive: 1})`, errNamePermission},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := runString(t, vm, `var r = "no error"; try { `+c.call+`; } catch (e) { r = e.name; } r;`)
			if got != c.want {
				t.Errorf("%s threw %q, want %s", c.call, got, c.want)
			}
		})
	}
	//A non-admin sees the limits that apply, not the server settings
	if got := runString(t, vm, `var s = downloader.settings(); (s.server === undefined) + " " + (s.limits !== undefined)`); got != "true true" {
		t.Errorf("settings() of a non-admin: %s", got)
	}
}
