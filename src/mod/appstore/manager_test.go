package appstore

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// memStore is an in-memory Store for tests
type memStore struct {
	mu   sync.Mutex
	rows map[string][]byte
	fail bool
}

func newMemStore() *memStore { return &memStore{rows: map[string][]byte{}} }

func (s *memStore) NewTable(string) error { return nil }

func (s *memStore) KeyExists(table string, key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.rows[table+"/"+key]
	return ok
}

func (s *memStore) Read(table string, key string, assignee interface{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return json.Unmarshal(s.rows[table+"/"+key], assignee)
}

func (s *memStore) Write(table string, key string, value interface{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail {
		return errors.New("disk full")
	}
	js, err := json.Marshal(value)
	s.rows[table+"/"+key] = js
	return err
}

func (s *memStore) Delete(table string, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.rows, table+"/"+key)
	return nil
}

// newTestManager returns a manager with an empty source list that may connect
// to the test servers on this machine
func newTestManager(t *testing.T, store *memStore) *Manager {
	t.Helper()
	if !store.KeyExists(tableName, keySources) {
		store.Write(tableName, keySources, []*Source{})
	}
	m, err := NewManager(Options{
		Store:         store,
		DataDir:       t.TempDir(),
		Available:     func() bool { return true },
		Architecture:  func() string { return "amd64" },
		Engine:        newTestEngine(t),
		ValidateToken: func(w http.ResponseWriter, r *http.Request) bool { return r.FormValue("csrft") == "good" },
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	m.images.client.Transport = http.DefaultTransport
	return m
}

// refresh downloads a source and waits for it
func refresh(t *testing.T, m *Manager, id string) Source {
	t.Helper()
	state, err := m.beginRefresh(id)
	if err != nil || state == nil {
		t.Fatalf("beginRefresh: %v, state %v", err, state)
	}
	m.runRefresh(id, state)
	for _, source := range m.Sources() {
		if source.ID == id {
			return source
		}
	}
	return Source{}
}

// addSource adds a store served by handler
func addSource(t *testing.T, m *Manager, handler http.HandlerFunc) string {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	id, err := m.AddSource(server.URL + "/store.zip")
	if err != nil {
		t.Fatalf("AddSource: %v", err)
	}
	return id
}

func TestNewInstallation(t *testing.T) {
	m, err := NewManager(Options{Store: newMemStore(), DataDir: t.TempDir(), Engine: newTestEngine(t)})
	if err != nil {
		t.Fatal(err)
	}
	if m.Settings().AutoRefresh {
		t.Error("app lists must not update themselves by default")
	}
	sources := m.Sources()
	if len(sources) != len(Presets) {
		t.Fatalf("%d sources, want %d", len(sources), len(Presets))
	}
	for i, source := range sources {
		if source.ID == "" || source.CheckedAt != 0 || source.Enabled != Presets[i].Enabled {
			t.Errorf("unexpected preset %+v", source)
		}
		if normalized, err := normalizeURL(source.URL); err != nil || normalized != source.URL {
			t.Errorf("preset address %q is not in its normal form %q, %v", source.URL, normalized, err)
		}
	}
	if _, err := NewManager(Options{DataDir: "x"}); err == nil {
		t.Error("accepted no database")
	}
}

func TestSourceListIsKept(t *testing.T) {
	store := newMemStore()
	m := newTestManager(t, store)
	id, err := m.AddSource(" https://Example.com/store.zip#top ")
	if err != nil {
		t.Fatal(err)
	}
	for _, address := range []string{
		"https://example.com/store.zip", //The same one
		"", "ftp://example.com/a.zip", "example.com/a.zip", "https://", "https://me:secret@example.com/a.zip",
		"https://example.com/" + strings.Repeat("a", maxURLLength),
	} {
		if _, err := m.AddSource(address); err == nil {
			t.Errorf("accepted %.60q", address)
		}
	}
	if err := m.EnableSource(id, false); err != nil {
		t.Fatal(err)
	}
	if err := m.SetSettings(Settings{AutoRefresh: true}); err != nil {
		t.Fatal(err)
	}

	again := newTestManager(t, store)
	sources := again.Sources()
	if len(sources) != 1 || sources[0].URL != "https://example.com/store.zip" || sources[0].Enabled || !again.Settings().AutoRefresh {
		t.Fatalf("after a restart: %+v, %+v", sources, again.Settings())
	}
	if err := again.RemoveSource(id); err != nil {
		t.Fatal(err)
	}
	if err := again.RemoveSource(id); err == nil {
		t.Error("removed a store twice")
	}
	if got := newTestManager(t, store).Sources(); len(got) != 0 {
		t.Errorf("presets or removed stores came back: %+v", got)
	}
}

func TestFailedSaveChangesNothing(t *testing.T) {
	store := newMemStore()
	m := newTestManager(t, store)
	id, _ := m.AddSource("https://example.com/a.zip")
	store.fail = true
	if _, err := m.AddSource("https://example.com/b.zip"); err == nil {
		t.Error("AddSource reported success")
	}
	if m.EnableSource(id, false) == nil || m.RemoveSource(id) == nil || m.SetSettings(Settings{AutoRefresh: true}) == nil {
		t.Error("a failed save was reported as success")
	}
	if sources := m.Sources(); len(sources) != 1 || !sources[0].Enabled || m.Settings().AutoRefresh {
		t.Errorf("state changed anyway: %+v", sources)
	}
}

func TestRefresh(t *testing.T) {
	content := makeZip(t,
		"s/store-config.json", `{"name":"Test Store"}`,
		"s/Apps/NotePad/docker-compose.yml", noteApp)
	requests, notModified := 0, 0
	m := newTestManager(t, newMemStore())
	id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) {
		requests++
		w.Header().Set("ETag", `"v1"`)
		if r.Header.Get("If-None-Match") == `"v1"` {
			notModified++
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Write(content)
	})
	if _, err := m.Detail(id, "com.example.notepad"); err == nil {
		t.Error("found an app before the download")
	}

	source := refresh(t, m, id)
	if source.ErrorCode != "" || source.Apps != 1 || source.Name.In("") != "Test Store" || source.UpdatedAt == 0 {
		t.Fatalf("after the first refresh: %+v", source)
	}
	if apps := m.Apps("", "zh-tw"); len(apps) != 1 || apps[0].Title != "記事本" || apps[0].Source != id {
		t.Fatalf("apps = %+v", apps)
	}
	if _, err := m.Detail(id, "com.example.notepad"); err != nil {
		t.Errorf("Detail: %v", err)
	}
	if source = refresh(t, m, id); source.ErrorCode != "" || notModified != 1 || source.Apps != 1 {
		t.Errorf("an unchanged store was downloaded again: %d of %d, %+v", notModified, requests, source)
	}

	//A damaged copy is replaced rather than kept by a "not modified"
	if err := os.WriteFile(m.zipPath(id), []byte("damaged"), 0644); err != nil {
		t.Fatal(err)
	}
	m.dropCatalogue(id)
	if apps := m.Apps("", ""); len(apps) != 0 {
		t.Errorf("apps from a damaged copy: %+v", apps)
	}
	if source = refresh(t, m, id); source.ErrorCode != "" || len(m.Apps("", "")) != 1 {
		t.Errorf("the damaged copy was not replaced: %+v", source)
	}

	//Switched off stores show nothing, also not by id
	if err := m.EnableSource(id, false); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Detail(id, "com.example.notepad"); err == nil || len(m.Apps("", "")) != 0 {
		t.Error("a store that is off still shows its apps")
	}
	if err := m.RemoveSource(id); err != nil {
		t.Fatal(err)
	}
	if files, _ := filepath.Glob(filepath.Join(m.opts.DataDir, "*.*")); len(files) != 0 {
		t.Errorf("left behind: %v", files)
	}
}

func TestRefreshFailures(t *testing.T) {
	good := makeZip(t, "Apps/A/docker-compose.yml", simpleApp("a", ""))
	reply := func(status int, body []byte) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
			w.Write(body)
		}
	}
	cases := []struct {
		name    string
		handler http.HandlerFunc
		want    string
	}{
		{"gone", reply(404, []byte("not found")), codeStatus},
		{"web page", reply(200, []byte("<html></html>")), codeNotZip},
		{"half a zip", reply(200, good[:len(good)/2]), codeNotZip},
		{"version 2", reply(200, []byte(`{"store_id":"x","apps":[]}`)), codeVersion2},
		{"other JSON", reply(200, []byte(`{"error":"x"}`)), codeNotZip},
		{"no apps", reply(200, makeZip(t, "readme.md", "x")), codeNoApps},
		{"cut off", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "100000")
			w.Write(good)
		}, codeNetwork},
		{"too big", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "99999999999")
		}, codeTooBig},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var broken atomic.Bool
			m := newTestManager(t, newMemStore())
			id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) {
				if broken.Load() {
					c.handler(w, r)
					return
				}
				w.Write(good)
			})
			refresh(t, m, id)
			broken.Store(true)
			source := refresh(t, m, id)
			if source.ErrorCode != c.want {
				t.Errorf("error %q (%s), want %q", source.ErrorCode, source.ErrorDetail, c.want)
			}
			if apps := m.Apps("", ""); len(apps) != 1 || source.Apps != 1 {
				t.Errorf("the last good list was lost: %+v", apps)
			}
			if files, _ := filepath.Glob(filepath.Join(m.opts.DataDir, "*.download")); len(files) != 0 {
				t.Errorf("left behind: %v", files)
			}
			broken.Store(false)
			if source := refresh(t, m, id); source.ErrorCode != "" {
				t.Errorf("the error stayed: %+v", source)
			}
		})
	}
}

func TestConnectionErrors(t *testing.T) {
	m := newTestManager(t, newMemStore())
	closed := httptest.NewServer(http.NotFoundHandler())
	address := closed.URL
	closed.Close()
	id, err := m.AddSource(address + "/a.zip")
	if err != nil {
		t.Fatal(err)
	}
	if source := refresh(t, m, id); source.ErrorCode != codeNetwork {
		t.Errorf("closed port: %+v", source)
	}

	//.invalid never resolves (RFC 2606)
	if id, err = m.AddSource("https://store.invalid/a.zip"); err != nil {
		t.Fatal(err)
	}
	if source := refresh(t, m, id); source.ErrorCode == "" || source.Apps != 0 {
		t.Errorf("host that does not exist: %+v", source)
	}
	if got := connectionError(context.DeadlineExceeded).Code; got != codeTimeout {
		t.Errorf("deadline = %q", got)
	}
}

func TestPublicStoreCannotReachLocalNetwork(t *testing.T) {
	reached := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached = true }))
	defer server.Close()
	//What a public store gets, asked to follow a redirect to this machine
	m := newTestManager(t, newMemStore())
	m.transportFor = func(context.Context, string) http.RoundTripper { return newTransport(false) }
	id, err := m.AddSource(server.URL + "/a.zip")
	if err != nil {
		t.Fatal(err)
	}
	if source := refresh(t, m, id); source.ErrorCode != codePrivate || reached {
		t.Errorf("reached %v, %+v", reached, source)
	}
	//An address in the local network that the administrator typed in is fine
	response, err := (&http.Client{Transport: transportFor(context.Background(), "127.0.0.1")}).Get(server.URL)
	if err != nil {
		t.Fatalf("a store in the local network: %v", err)
	}
	response.Body.Close()
}

func TestRemoveWhileDownloading(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	m := newTestManager(t, newMemStore())
	id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() { close(started) })
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	defer close(release)
	state, err := m.beginRefresh(id)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := m.beginRefresh(id); again != nil || err != nil {
		t.Errorf("a second download started: %v, %v", again, err)
	}
	done := make(chan struct{})
	go func() { m.runRefresh(id, state); close(done) }()
	<-started
	if err := m.RemoveSource(id); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the download of a removed store goes on")
	}
	if len(m.Sources()) != 0 || len(m.refreshing) != 0 {
		t.Errorf("sources %+v, refreshing %v", m.Sources(), m.refreshing)
	}
}

func TestNightlyRefreshIsOptIn(t *testing.T) {
	requests := 0
	content := makeZip(t, "Apps/A/docker-compose.yml", simpleApp("a", ""))
	m := newTestManager(t, newMemStore())
	id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) { requests++; w.Write(content) })

	m.NightlyRefresh()
	if requests != 0 {
		t.Fatal("updated without being asked")
	}
	if err := m.SetSettings(Settings{AutoRefresh: true}); err != nil {
		t.Fatal(err)
	}
	m.NightlyRefresh()
	if requests != 1 || len(m.Apps("", "")) != 1 {
		t.Errorf("%d requests", requests)
	}
	m.EnableSource(id, false)
	m.NightlyRefresh()
	if requests != 1 {
		t.Error("updated a store that is off")
	}
	m.EnableSource(id, true)
	m.opts.Available = func() bool { return false }
	m.NightlyRefresh()
	if requests != 1 {
		t.Error("updated without Docker")
	}
}

func TestConcurrentUse(t *testing.T) {
	content := makeZip(t, "Apps/NotePad/docker-compose.yml", noteApp, "Apps/NotePad/icon.png", string(pngImage))
	m := newTestManager(t, newMemStore())
	id := addSource(t, m, func(w http.ResponseWriter, r *http.Request) { w.Write(content) })
	refresh(t, m, id)
	var group sync.WaitGroup
	for i := 0; i < 8; i++ {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			for n := 0; n < 15; n++ {
				if i == 0 {
					m.StartRefresh(id)
					continue
				}
				m.Info("en-us")
				if len(m.Apps("", "en-us")) != 1 {
					t.Error("the list was empty during a refresh")
				}
				if _, err := m.Detail(id, "com.example.notepad"); err != nil {
					t.Errorf("Detail: %v", err)
				}
				if _, _, err := m.Image(id, "com.example.notepad", "icon", 0); err != nil {
					t.Errorf("Image: %v", err)
				}
			}
		}(i)
	}
	group.Wait()
	for end := time.Now().Add(10 * time.Second); m.Info("").Sources[0].Refreshing; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the refresh does not end")
		}
	}
}
