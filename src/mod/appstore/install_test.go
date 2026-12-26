package appstore

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// testEngine keeps stacks in a folder and pretends to run them
type testEngine struct {
	mu         sync.Mutex
	dir        string
	containers []Container
	volumes    []string
	calls      []string
	fail       map[string]error                     //By step: check, save, pull, start, stop
	during     map[string]func(ctx context.Context) //Runs in a step
}

func newTestEngine(t *testing.T) *testEngine {
	return &testEngine{dir: t.TempDir(), fail: map[string]error{}, during: map[string]func(context.Context){}}
}

func (e *testEngine) step(ctx context.Context, name string, stack string) error {
	e.mu.Lock()
	e.calls = append(e.calls, name+" "+stack)
	during, err := e.during[name], e.fail[name]
	e.mu.Unlock()
	if during != nil {
		during(ctx)
	}
	if ctx.Err() != nil {
		return errors.New("signal: killed")
	}
	return err
}

func (e *testEngine) Containers() ([]Container, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]Container{}, e.containers...), nil
}

func (e *testEngine) Volumes() ([]string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string{}, e.volumes...), nil
}

func (e *testEngine) Stacks() ([]string, error) {
	entries, err := os.ReadDir(e.dir)
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names, err
}

func (e *testEngine) StackFile(name string) (string, error) {
	content, err := os.ReadFile(filepath.Join(e.dir, name, "docker-compose.yml"))
	return string(content), err
}

func (e *testEngine) StackFolder(name string) string { return filepath.Join(e.dir, name) }

func (e *testEngine) Check(name string, content string) (string, error) {
	return content, e.step(context.Background(), "check", name)
}

func (e *testEngine) Save(name string, content string) error {
	os.MkdirAll(e.StackFolder(name), 0755)
	os.WriteFile(filepath.Join(e.StackFolder(name), "docker-compose.yml"), []byte(content), 0644)
	return e.step(context.Background(), "save", name)
}

func (e *testEngine) Pull(ctx context.Context, name string, output func(string)) error {
	output(" app Pulling ")
	output(" 0123456789ab Downloading [=>  ] 1MB/2MB")
	output(" 0123456789ab Pull complete ")
	output(" ba9876543210 Waiting ")
	return e.step(ctx, "pull", name)
}

func (e *testEngine) Start(ctx context.Context, name string, output func(string)) error {
	err := e.step(ctx, "start", name)
	if err == nil {
		e.mu.Lock()
		defer e.mu.Unlock()
		e.containers = append(e.containers, Container{Name: name + "-app-1", Project: name, State: "running"})
	}
	return err
}

func (e *testEngine) Stop(ctx context.Context, name string, volumes bool, output func(string)) error {
	step := "stop"
	if volumes {
		step = "stopvolumes"
	}
	err := e.step(ctx, step, name)
	if err == nil {
		e.mu.Lock()
		defer e.mu.Unlock()
		left := []Container{}
		for _, container := range e.containers {
			if container.Project != name {
				left = append(left, container)
			}
		}
		e.containers = left
	}
	return err
}

func (e *testEngine) Logs(name string, lines int) string { return "app-1 | last words of " + name }

func (e *testEngine) Remove(name string) error { return os.RemoveAll(e.StackFolder(name)) }

func (e *testEngine) set(change func()) {
	e.mu.Lock()
	defer e.mu.Unlock()
	change()
}

// listings stands in for Container Apps
type listings struct {
	mu   sync.Mutex
	apps map[string]Listing
}

func (l *listings) get(stack string) (Listing, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	app, ok := l.apps[stack]
	return app, ok
}

const installApp = `name: note-pad
services:
  web:
    image: example/note-pad:1.2
    environment: {PUID: $PUID, DB_PASSWORD: casaos}
    ports: ['8080:80']
    volumes: ['/DATA/AppData/note-pad:/data']
  db:
    image: example/database:9
    environment: {PASSWORD: casaos}
    volumes: ['/DATA/AppData/note-pad-db:/db', '/DATA/Media:/media']
x-casaos:
  id: note
  main: web
  title: Note Pad
  port_map: 8080
  index: /start
  icon: icon.png
`

// installServer is a manager with a store of two apps on a server where ArozOS
// uses port 8080
func installServer(t *testing.T) (*Manager, *testEngine, *listings, string) {
	t.Helper()
	m := newTestManager(t, newMemStore())
	engine := m.opts.Engine.(*testEngine)
	list := &listings{apps: map[string]Listing{}}
	m.settleTime = 0
	m.portListening = func(int, string) bool { return false }
	m.opts.ReservedPorts = func() map[int]string { return map[int]string{8080: "ArozOS"} }
	m.opts.Publish = func(app Listing) error {
		list.mu.Lock()
		defer list.mu.Unlock()
		list.apps[app.Stack] = app
		return nil
	}
	m.opts.Unpublish = func(stack string) {
		list.mu.Lock()
		defer list.mu.Unlock()
		delete(list.apps, stack)
	}
	m.opts.Published = func(stack string) string {
		if _, ok := list.get(stack); ok {
			return "app-" + stack
		}
		return ""
	}

	id := sourceID("https://store.example/apps.zip")
	m.sources = []*Source{{ID: id, URL: "https://store.example/apps.zip", Enabled: true}}
	os.WriteFile(m.zipPath(id), makeZip(t,
		"s/Apps/Note/docker-compose.yml", installApp, "s/Apps/Note/icon.png", string(pngImage),
		"s/Apps/Power/docker-compose.yml", strings.Replace(service("privileged: true", "ports: ['9000:9000']"), "title: Test", "id: power\n  title: Power", 1),
		"s/Apps/Other/docker-compose.yml", simpleApp("other", "  id: other\n  architectures: [arm64]\n"),
	), 0644)
	data := filepath.Join(t.TempDir(), "apps")
	if err := m.SetDataFolder(data); err != nil {
		t.Fatalf("SetDataFolder: %v", err)
	}
	return m, engine, list, id
}

// wait returns a job once it ended
func wait(t *testing.T, m *Manager, id string) JobLog {
	t.Helper()
	for i := 0; i < 1000; i++ {
		log, err := m.Job(id, 0)
		if err != nil {
			t.Fatalf("Job: %v", err)
		}
		if log.State != jobRunning {
			return log
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the job does not end")
	return JobLog{}
}

// install sends what the dialog is filled in with
func install(t *testing.T, m *Manager, source string, app string, change func(*Request)) *Reply {
	t.Helper()
	plan, err := m.Plan(source, app, "en-us")
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	request := Request{Source: source, App: app, Lang: "en-us", Answers: plan.answers()}
	if change != nil {
		change(&request)
	}
	reply, err := m.Install(request, "admin")
	if err != nil {
		t.Fatalf("Install: %v", err)
	}
	return reply
}

func mustInstall(t *testing.T, m *Manager, source string, app string, change func(*Request)) JobLog {
	t.Helper()
	reply := install(t, m, source, app, change)
	if reply.Job == "" {
		t.Fatalf("not installed: %+v", reply)
	}
	log := wait(t, m, reply.Job)
	if log.State != jobDone {
		t.Fatalf("job = %+v", log)
	}
	return log
}

func TestInstall(t *testing.T) {
	m, engine, list, source := installServer(t)
	log := mustInstall(t, m, source, "note", func(r *Request) { r.Answers.Groups = []string{"family"} })
	if log.Layers != 2 || log.LayersDone != 1 || strings.Join(log.Lines, "|") != "app Pulling" || log.Warning != "" {
		t.Errorf("job = %+v", log)
	}
	if calls := strings.Join(engine.calls, ","); calls != "check note-pad,save note-pad,pull note-pad,start note-pad" {
		t.Errorf("calls = %s", calls)
	}
	content, _ := engine.StackFile("note-pad")
	if !strings.Contains(content, "8081:80") || strings.Contains(content, storeKey) {
		t.Errorf("compose file:\n%s", content)
	}
	data := m.DataFolder()
	for _, folder := range []string{"AppData/note-pad", "AppData/note-pad-db", "Media"} {
		if info, err := os.Stat(filepath.Join(data, filepath.FromSlash(folder))); err != nil || !info.IsDir() {
			t.Errorf("%s was not created", folder)
		}
	}
	app, ok := list.get("note-pad")
	if !ok || app.Title != "Note Pad" || app.Web != (WebPage{Port: 8081, Path: "/start"}) || string(app.Icon) != string(pngImage) ||
		app.Image == "" || app.User != "admin" || len(app.Groups) != 1 {
		t.Errorf("listing = %+v", app)
	}
	record, ok := m.record("note-pad")
	if !ok || !record.Ready || record.Source != source || record.App != "note" || record.Version != "" || record.SourceURL == "" {
		t.Errorf("record = %+v", record)
	}

	installed, err := m.Installed()
	if err != nil || len(installed) != 1 {
		t.Fatalf("installed = %+v %v", installed, err)
	}
	if got := installed[0]; got.State != "running" || got.Slug != "app-note-pad" || len(got.DataFolders) != 2 {
		t.Errorf("installed = %+v", got)
	}

	//A second one gets its own name, title, port and folders, also when the
	//first one has data and other settings than usual
	os.WriteFile(filepath.Join(data, "AppData", "note-pad-db", "table"), []byte("x"), 0644)
	if plan, err := m.Plan(source, "note", "en-us"); err != nil || plan.Remembered {
		t.Errorf("the settings of a running copy are used again, %v", err)
	}
	mustInstall(t, m, source, "note", nil)
	content, _ = engine.StackFile("note-pad-2")
	if !strings.Contains(content, "8082:80") || !strings.Contains(content, "note-pad-2") || !strings.Contains(content, "note-pad-db-2") {
		t.Errorf("second compose file:\n%s", content)
	}
	if app, _ := list.get("note-pad-2"); app.Title != "Note Pad (note-pad-2)" {
		t.Errorf("title of the second one = %q", app.Title)
	}
}

func TestInstallAsksForSharedData(t *testing.T) {
	m, _, _, source := installServer(t)
	mustInstall(t, m, source, "note", nil)
	database := filepath.Join(m.DataFolder(), "AppData", "note-pad-db")
	change := func(r *Request) {
		for key := range r.Answers.Folders {
			if strings.HasPrefix(key, "db") {
				r.Answers.Folders[key] = database
			}
		}
	}
	reply := install(t, m, source, "note", change)
	if reply.Job != "" || len(reply.Access) != 1 || reply.Access[0].Kind != accessShared || reply.Access[0].By != "note-pad" {
		t.Fatalf("reply = %+v", reply)
	}
	mustInstall(t, m, source, "note", func(r *Request) {
		change(r)
		r.Accepted = []string{reply.Access[0].ID}
	})
}

func TestHoldsData(t *testing.T) {
	data, other := t.TempDir(), t.TempDir()
	for _, folder := range []string{filepath.Join(data, "AppData", "note"), filepath.Join(data, "Media"), other} {
		os.MkdirAll(folder, 0755)
		os.WriteFile(filepath.Join(folder, "file"), []byte("x"), 0644)
	}
	os.MkdirAll(filepath.Join(data, "AppData", "empty"), 0755)
	for folder, want := range map[string]bool{
		filepath.Join(data, "AppData", "note"):  true,
		filepath.Join(data, "AppData", "empty"): false,
		filepath.Join(data, "AppData", "gone"):  false,
		filepath.Join(data, "AppData"):          false,
		filepath.Join(data, "Media"):            false, //For all apps
		other:                                   true,  //Chosen for this app
		"/dev":                                  false,
	} {
		if got := holdsData(data, folder); got != want {
			t.Errorf("%s = %v", folder, got)
		}
	}
}

func TestInstallAsksForDangerousAccess(t *testing.T) {
	m, _, _, source := installServer(t)
	reply := install(t, m, source, "power", nil)
	if reply.Job != "" || len(reply.Access) != 1 || reply.Access[0].Kind != accessPrivileged {
		t.Fatalf("reply = %+v", reply)
	}
	if stacks, _ := m.opts.Engine.Stacks(); len(stacks) != 0 {
		t.Errorf("something was saved: %v", stacks)
	}
	mustInstall(t, m, source, "power", func(r *Request) { r.Accepted = []string{reply.Access[0].ID} })

	//What was agreed to is not a pass for something else in an edited file
	reply = install(t, m, source, "power", func(r *Request) {
		r.Accepted = []string{reply.Access[0].ID}
		r.Compose = "services: {app: {image: x, privileged: true, pid: host}}"
		r.Answers.Web.Port = 0
	})
	if reply.Job != "" || len(reply.Access) != 1 || reply.Access[0].Kind != accessNamespace {
		t.Errorf("reply = %+v", reply)
	}
}

func TestInstallRefuses(t *testing.T) {
	m, engine, _, source := installServer(t)
	mustInstall(t, m, source, "note", nil)
	engine.containers = append(engine.containers, Container{Name: "old", State: "exited", Project: "elsewhere", Ports: []string{"9100/tcp"}})
	tests := []struct {
		name, app string
		change    func(*Request)
		want      string
	}{
		{"port of ArozOS", "note", func(r *Request) { r.Answers.Ports["web/80/tcp"] = "8080" }, "portused"},
		{"port of a stopped container", "note", func(r *Request) { r.Answers.Ports["web/80/tcp"] = "9100" }, "portused"},
		{"port of another stack", "note", func(r *Request) { r.Answers.Ports["web/80/tcp"] = "8081" }, "portused"},
		{"name in use", "note", func(r *Request) { r.Answers.Name = "note-pad" }, "nameused"},
		{"name of another project", "note", func(r *Request) { r.Answers.Name = "elsewhere" }, "nameused"},
		{"bad name", "note", func(r *Request) { r.Answers.Name = "../x" }, "name"},
		{"other processor", "other", nil, "architecture"},
		{"not a compose file", "note", func(r *Request) { r.Compose = "x: ["; engine.fail["check"] = errors.New("yaml: bad") }, "compose"},
	}
	for _, test := range tests {
		reply := install(t, m, source, test.app, test.change)
		codes := []string{}
		for _, problem := range reply.Problems {
			codes = append(codes, problem.Code)
		}
		if reply.Job != "" || !strings.HasPrefix(strings.Join(codes, ","), test.want) {
			t.Errorf("%s: reply = %+v", test.name, reply)
		}
		delete(engine.fail, "check")
	}
	if stacks, _ := engine.Stacks(); len(stacks) != 1 {
		t.Errorf("stacks = %v", stacks)
	}

	m.SetSettings(Settings{})
	if _, err := m.Install(Request{Source: source, App: "note"}, "admin"); err == nil {
		t.Errorf("installed without a data folder")
	}
}

func TestFailedInstallIsUndone(t *testing.T) {
	for _, step := range []string{"pull", "start"} {
		m, engine, list, source := installServer(t)
		engine.fail[step] = errors.New("no luck with " + step)
		reply := install(t, m, source, "note", func(r *Request) { r.Answers.Environment["db/PASSWORD"] = "mine" })
		log := wait(t, m, reply.Job)
		if log.State != jobFailed || log.Error != "no luck with "+step || log.Stage != step ||
			!strings.Contains(strings.Join(log.Lines, "|"), "last words of note-pad") {
			t.Errorf("%s: job = %+v", step, log)
		}
		if stacks, _ := engine.Stacks(); len(stacks) != 0 {
			t.Errorf("%s: stacks = %v", step, stacks)
		}
		if _, ok := list.get("note-pad"); ok {
			t.Errorf("%s: still in Container Apps", step)
		}
		if _, err := os.Stat(filepath.Join(m.DataFolder(), "AppData")); !os.IsNotExist(err) {
			t.Errorf("%s: empty folders are left", step)
		}
		if err := m.DismissJob(reply.Job); err != nil || len(m.Jobs()) != 0 {
			t.Errorf("%s: jobs = %v, %v", step, m.Jobs(), err)
		}
	}
}

func TestCancelInstall(t *testing.T) {
	m, engine, _, source := installServer(t)
	started := make(chan bool)
	engine.during["pull"] = func(ctx context.Context) {
		close(started)
		<-ctx.Done()
	}
	reply := install(t, m, source, "note", nil)
	<-started
	if err := m.DismissJob(reply.Job); err == nil {
		t.Errorf("a running job was dismissed")
	}
	if _, err := m.Uninstall("note-pad", false, "admin"); err == nil {
		t.Errorf("uninstalled during the install")
	}
	if installed, err := m.Installed(); err != nil || len(installed) != 0 {
		t.Errorf("installed during the install = %+v, %v", installed, err)
	}
	if err := m.CancelJob(reply.Job); err != nil {
		t.Fatal(err)
	}
	if log := wait(t, m, reply.Job); log.State != jobCanceled || log.Error != "" {
		t.Errorf("job = %+v", log)
	}
	if stacks, _ := engine.Stacks(); len(stacks) != 0 {
		t.Errorf("stacks = %v", stacks)
	}
	if err := m.CancelJob(reply.Job); err == nil {
		t.Errorf("canceled twice")
	}
}

func TestContainerThatDoesNotStay(t *testing.T) {
	m, engine, list, source := installServer(t)
	engine.during["start"] = func(context.Context) {
		engine.set(func() {
			engine.containers = append(engine.containers, Container{Name: "note-pad-db-1", Project: "note-pad", State: "exited", ExitCode: 1})
		})
	}
	log := wait(t, m, install(t, m, source, "note", nil).Job)
	if log.State != jobDone || log.Warning != "exited" || log.Detail != "note-pad-db-1" {
		t.Errorf("job = %+v", log)
	}
	if _, ok := list.get("note-pad"); !ok {
		t.Errorf("not in Container Apps")
	}
}

func TestUninstall(t *testing.T) {
	for _, deleteData := range []bool{false, true} {
		m, engine, list, source := installServer(t)
		mustInstall(t, m, source, "note", func(r *Request) { r.Answers.Environment["db/PASSWORD"] = "mine" })
		apps := filepath.Join(m.DataFolder(), "AppData")
		database := filepath.Join(apps, "note-pad-db", "table")
		film := filepath.Join(m.DataFolder(), "Media", "film")
		os.WriteFile(database, []byte("x"), 0644)
		os.WriteFile(film, []byte("x"), 0644)
		os.Mkdir(filepath.Join(apps, "unrelated"), 0755)

		if _, err := m.Uninstall("missing", deleteData, "admin"); err == nil {
			t.Errorf("uninstalled an app that is not there")
		}
		id, err := m.Uninstall("note-pad", deleteData, "admin")
		if err != nil {
			t.Fatal(err)
		}
		if log := wait(t, m, id); log.State != jobDone || log.Warning != "" {
			t.Errorf("job = %+v", log)
		}
		if stacks, _ := engine.Stacks(); len(stacks) != 0 {
			t.Errorf("stacks = %v", stacks)
		}
		if _, ok := list.get("note-pad"); ok {
			t.Errorf("still in Container Apps")
		}
		_, err = os.Stat(database)
		if os.IsNotExist(err) != deleteData {
			t.Errorf("deleteData %v: %v", deleteData, err)
		}
		if _, err := os.Stat(film); err != nil {
			t.Errorf("a shared folder was deleted")
		}
		if _, err := os.Stat(filepath.Join(apps, "unrelated")); err != nil {
			t.Errorf("the folder of another app was deleted")
		}

		//A new install meets the database of the old one, if that is still there
		plan, err := m.Plan(source, "note", "en-us")
		if err != nil {
			t.Fatal(err)
		}
		password := plan.answers().Environment["db/PASSWORD"]
		if plan.Remembered == deleteData || (password == "mine") == deleteData {
			t.Errorf("deleteData %v: remembered %v, password %q", deleteData, plan.Remembered, password)
		}
	}
}

func TestFailedStopKeepsTheApp(t *testing.T) {
	m, engine, list, source := installServer(t)
	mustInstall(t, m, source, "note", nil)
	engine.set(func() { engine.fail["stopvolumes"] = errors.New("engine is gone") })
	id, err := m.Uninstall("note-pad", true, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if log := wait(t, m, id); log.State != jobFailed {
		t.Errorf("job = %+v", log)
	}
	_, listed := list.get("note-pad")
	if _, ok := m.record("note-pad"); !ok || !listed {
		t.Errorf("the app is gone though it still runs")
	}
	if _, err := os.Stat(filepath.Join(m.DataFolder(), "AppData", "note-pad")); err != nil {
		t.Errorf("its data is gone though it still runs")
	}
}

func TestDataOfOthersIsKept(t *testing.T) {
	m, engine, _, source := installServer(t)
	mustInstall(t, m, source, "note", nil)
	shared := filepath.Join(m.DataFolder(), "AppData", "note-pad-db", "export")
	engine.Save("reader", "services: {app: {image: x, volumes: [{type: bind, source: '"+shared+"', target: /x}]}}")
	installed, _ := m.Installed()
	if len(installed) != 1 || len(installed[0].DataFolders) != 1 || filepath.Base(installed[0].DataFolders[0]) != "note-pad" {
		t.Errorf("installed = %+v", installed)
	}
}

func TestDataBoundToAVolumeOfOthersIsKept(t *testing.T) {
	m, engine, _, source := installServer(t)
	mustInstall(t, m, source, "note", nil)
	database := filepath.Join(m.DataFolder(), "AppData", "note-pad-db")
	engine.Save("reader", "services: {app: {image: x, volumes: ['db:/x']}}\n"+
		"volumes:\n  db: {driver_opts: {type: none, o: bind, device: '"+filepath.Join(database, "export")+"'}}\n")
	installed, _ := m.Installed()
	if len(installed) != 1 || len(installed[0].DataFolders) != 1 || filepath.Base(installed[0].DataFolders[0]) != "note-pad" {
		t.Errorf("installed = %+v", installed)
	}
}

func TestSharedVolumesAreKept(t *testing.T) {
	const own = "services: {app: {image: x, volumes: ['db:/db']}}\nvolumes: {db: {}}\n"
	tests := []struct {
		name, other string
		call        string
		warning     string
	}{
		{"alone", "volumes: {db: {}}", "stopvolumes note-pad", ""},
		{"used by name", "volumes: {db: {external: true, name: note-pad_db}}", "stop note-pad", "data"},
	}
	for _, test := range tests {
		m, engine, _, _ := installServer(t)
		engine.Save("note-pad", own)
		engine.Save("reader", "services: {app: {image: x}}\n"+test.other+"\n")
		if err := m.saveRecord("note-pad", Record{Ready: true}); err != nil {
			t.Fatal(err)
		}
		id, err := m.Uninstall("note-pad", true, "admin")
		if err != nil {
			t.Fatal(err)
		}
		log := wait(t, m, id)
		if log.State != jobDone || log.Warning != test.warning || !strings.Contains(strings.Join(engine.calls, ","), test.call) {
			t.Errorf("%s: job = %+v, calls = %v", test.name, log, engine.calls)
		}
	}
}

func TestRemoveFoldersOnlyBelowAppData(t *testing.T) {
	data := t.TempDir()
	victim := filepath.Join(data, "Media")
	os.MkdirAll(filepath.Join(data, "AppData", "a", "b"), 0755)
	os.Mkdir(victim, 0755)
	for _, folder := range []string{victim, data, filepath.Join(data, "AppData"), filepath.Join(data, "AppData", "a", "b"), filepath.Join(data, "AppData", "..", "Media"), ""} {
		if err := removeFolders([]string{folder}, data); err == nil {
			t.Errorf("%q was accepted", folder)
		}
	}
	if err := removeFolders([]string{filepath.Join(data, "AppData", "a")}, ""); err == nil {
		t.Errorf("accepted without a data folder")
	}
	if err := removeFolders([]string{filepath.Join(data, "AppData", "a")}, data); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(victim); err != nil {
		t.Errorf("a folder outside AppData is gone")
	}
}

func TestMakeFolder(t *testing.T) {
	base := t.TempDir()
	created, err := makeFolder(filepath.Join(base, "a", "b"), 1000, 1000)
	if err != nil || len(created) != 2 {
		t.Fatalf("created = %v, %v", created, err)
	}
	if again, err := makeFolder(filepath.Join(base, "a", "b"), 1000, 1000); err != nil || len(again) != 0 {
		t.Errorf("created again = %v, %v", again, err)
	}
	os.WriteFile(filepath.Join(base, "file"), nil, 0644)
	if _, err := makeFolder(filepath.Join(base, "file", "x"), 1000, 1000); err == nil {
		t.Errorf("made a folder in a file")
	}
	os.WriteFile(filepath.Join(base, "a", "kept"), nil, 0644)
	removeEmpty(created)
	if _, err := os.Stat(filepath.Join(base, "a", "b")); !os.IsNotExist(err) {
		t.Errorf("the empty folder is left")
	}
	if _, err := os.Stat(filepath.Join(base, "a", "kept")); err != nil {
		t.Errorf("a file is gone")
	}
}

func TestAppUserIsNeverRoot(t *testing.T) {
	userID, groupID := appUser(filepath.Join(t.TempDir(), "missing", "folder"))
	if userID <= 0 || groupID <= 0 {
		t.Errorf("appUser = %d %d", userID, groupID)
	}
}

func TestSetDataFolder(t *testing.T) {
	m, _, _, _ := installServer(t)
	before := m.DataFolder()
	for _, folder := range []string{"", "relative", string(filepath.Separator), hostFolder("etc", "apps")} {
		if err := m.SetDataFolder(folder); err == nil {
			t.Errorf("%q was accepted", folder)
		}
	}
	if m.DataFolder() != before {
		t.Errorf("the folder changed to %q", m.DataFolder())
	}
}

func TestResumeInstalls(t *testing.T) {
	m, engine, list, source := installServer(t)
	engine.Save("note-pad", installApp)
	m.saveRecord("note-pad", Record{Source: source, App: "note", Title: "Note Pad", Answers: Answers{Web: WebPage{Port: 8081, Path: "/"}}})
	engine.Save("byhand", "services: {app: {image: x}}")
	m.ResumeInstalls()
	if _, ok := list.get("note-pad"); !ok {
		t.Errorf("not in Container Apps")
	}
	if record, _ := m.record("note-pad"); !record.Ready {
		t.Errorf("still not complete")
	}
	if len(list.apps) != 1 {
		t.Errorf("listings = %v", list.apps)
	}
}

func TestFailedPublicationIsTriedAgain(t *testing.T) {
	m, _, list, source := installServer(t)
	publish := m.opts.Publish
	m.opts.Publish = func(Listing) error { return errors.New("database is busy") }
	log := wait(t, m, install(t, m, source, "note", nil).Job)
	if log.State != jobDone || log.Warning != "publish" {
		t.Errorf("job = %+v", log)
	}
	if record, ok := m.record("note-pad"); !ok || record.Ready {
		t.Errorf("record = %+v", record)
	}
	if installed, err := m.Installed(); err != nil || len(installed) != 1 {
		t.Errorf("an app that runs is not listed: %+v, %v", installed, err)
	}

	//The server starts again
	m.opts.Publish = publish
	m.ResumeInstalls()
	if _, ok := list.get("note-pad"); !ok {
		t.Errorf("not in Container Apps")
	}
	if record, _ := m.record("note-pad"); !record.Ready {
		t.Errorf("still not complete")
	}
}

const volumeApp = `name: vault
services:
  app:
    image: example/vault
    environment: {PASSWORD: casaos}
    volumes: ['data:/data']
volumes:
  data:
x-casaos:
  title: Vault
`

func TestSettingsReturnWithADockerVolume(t *testing.T) {
	m, engine, _, source := installServer(t)
	os.WriteFile(m.zipPath(source), makeZip(t, "s/Apps/Vault/docker-compose.yml", volumeApp), 0644)
	m.dropCatalogue(source)
	app := m.Apps(source, "en-us")[0].ID
	mustInstall(t, m, source, app, func(r *Request) {
		r.Answers.Name = "my-vault"
		r.Answers.Environment["app/PASSWORD"] = "mine"
	})
	id, err := m.Uninstall("my-vault", false, "admin")
	if err != nil {
		t.Fatal(err)
	}
	wait(t, m, id)

	recalled := func() (bool, string, string) {
		t.Helper()
		plan, err := m.Plan(source, app, "en-us")
		if err != nil {
			t.Fatal(err)
		}
		return plan.Remembered, plan.Name, plan.answers().Environment["app/PASSWORD"]
	}
	//The volume was removed by hand: there is nothing to open with the password
	if remembered, name, password := recalled(); remembered || name != "vault" || password != "casaos" {
		t.Errorf("without the volume: %v %q %q", remembered, name, password)
	}
	engine.set(func() { engine.volumes = []string{"my-vault_data"} })
	if remembered, name, password := recalled(); !remembered || name != "my-vault" || password != "mine" {
		t.Errorf("with the volume: %v %q %q", remembered, name, password)
	}
	//Something else has the old name now, so the volume is out of reach
	engine.set(func() { engine.containers = []Container{{Name: "x", Project: "my-vault"}} })
	if remembered, _, password := recalled(); remembered || password != "casaos" {
		t.Errorf("name taken: %v %q", remembered, password)
	}
}

func TestJobLog(t *testing.T) {
	j := &job{layers: map[string]bool{}}
	for i := 0; i < maxJobLines+10; i++ {
		j.output("line")
	}
	j.output("  ")
	log := j.read(0)
	if len(log.Lines) != maxJobLines || log.Next != maxJobLines+10 {
		t.Errorf("%d lines, next %d", len(log.Lines), log.Next)
	}
	j.output("one more \xff")
	if log = j.read(log.Next); len(log.Lines) != 1 || log.Lines[0] != "one more " && log.Lines[0] != "one more" {
		t.Errorf("lines = %q", log.Lines)
	}
	if log = j.read(1 << 30); len(log.Lines) != 0 {
		t.Errorf("lines = %q", log.Lines)
	}
	if log = j.read(-5); len(log.Lines) != maxJobLines {
		t.Errorf("%d lines", len(log.Lines))
	}
}

func TestOldJobsAreDropped(t *testing.T) {
	m := newTestManager(t, newMemStore())
	hold := make(chan bool)
	first, err := m.startJob(JobInfo{Kind: "install", Name: "first"}, func(context.Context, *job) error { <-hold; return nil })
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxJobs+5; i++ {
		id, err := m.startJob(JobInfo{Kind: "install", Name: "x"}, func(context.Context, *job) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		wait(t, m, id)
	}
	if n := len(m.Jobs()); n > maxJobs {
		t.Errorf("%d jobs", n)
	}
	if _, err := m.Job(first, 0); err != nil {
		t.Errorf("a running job was dropped")
	}
	close(hold)
	wait(t, m, first)
}

func TestInstallHandlers(t *testing.T) {
	m, _, _, source := installServer(t)
	m.opts.HostPath = func(w http.ResponseWriter, r *http.Request, virtualPath string) (string, error) {
		if virtualPath != "user:/apps" {
			return "", errors.New("Folder not found")
		}
		return "/host/apps", nil
	}
	call := func(handler http.HandlerFunc, method string, values url.Values, result interface{}) string {
		t.Helper()
		request := httptest.NewRequest(method, "/?"+values.Encode(), nil)
		if method == http.MethodPost {
			request = httptest.NewRequest(method, "/", strings.NewReader(values.Encode()))
			request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		}
		recorder := httptest.NewRecorder()
		handler(recorder, request)
		if recorder.Code != http.StatusOK {
			return http.StatusText(recorder.Code)
		}
		failure := struct{ Error string }{}
		json.Unmarshal(recorder.Body.Bytes(), &failure)
		if failure.Error == "" && result != nil {
			if err := json.Unmarshal(recorder.Body.Bytes(), result); err != nil {
				t.Errorf("%v: %s", err, recorder.Body)
			}
		}
		return failure.Error
	}

	plan := Plan{}
	if message := call(m.HandlePlan, "GET", url.Values{"source": {source}, "app": {"note"}, "lang": {"en-us"}}, &plan); message != "" || plan.Name != "note-pad" {
		t.Fatalf("plan: %s %+v", message, plan)
	}
	js, _ := json.Marshal(Request{Source: source, App: "note", Answers: plan.answers()})
	values := url.Values{"request": {string(js)}}
	for name, handler := range map[string]http.HandlerFunc{"preview": m.HandlePreview, "install": m.HandleInstall, "uninstall": m.HandleUninstall, "cancel": m.HandleJobCancel, "dismiss": m.HandleJobDismiss} {
		if message := call(handler, "GET", values, nil); message != "Method Not Allowed" {
			t.Errorf("%s with GET: %q", name, message)
		}
		if message := call(handler, "POST", values, nil); message != "Unauthorized" {
			t.Errorf("%s without a token: %q", name, message)
		}
	}
	values.Set("csrft", "good")
	reply := Reply{}
	if message := call(m.HandlePreview, "POST", values, &reply); message != "" || !strings.Contains(reply.Compose, "8081:80") || reply.Job != "" {
		t.Errorf("preview: %s %+v", message, reply)
	}
	if message := call(m.HandleInstall, "POST", url.Values{"csrft": {"good"}, "request": {"{"}}, nil); message == "" {
		t.Errorf("a broken request was accepted")
	}
	reply = Reply{}
	if message := call(m.HandleInstall, "POST", values, &reply); message != "" || reply.Job == "" {
		t.Fatalf("install: %s %+v", message, reply)
	}
	wait(t, m, reply.Job)
	jobs, log, installed := []JobInfo{}, JobLog{}, []InstalledApp{}
	call(m.HandleJobs, "GET", nil, &jobs)
	call(m.HandleJob, "GET", url.Values{"id": {reply.Job}, "from": {"0"}}, &log)
	call(m.HandleInstalled, "GET", nil, &installed)
	if len(jobs) != 1 || log.State != jobDone || len(installed) != 1 {
		t.Errorf("jobs %+v, log %+v, installed %+v", jobs, log, installed)
	}
	if message := call(m.HandleJob, "GET", url.Values{"id": {"x"}}, nil); message == "" {
		t.Errorf("an unknown job was found")
	}
	if message := call(m.HandleUninstall, "POST", url.Values{"csrft": {"good"}, "name": {"../note-pad"}}, nil); message == "" {
		t.Errorf("a path was accepted as a name")
	}
	result := map[string]string{}
	if message := call(m.HandleHostPath, "GET", url.Values{"path": {"user:/apps"}}, &result); message != "" || result["Path"] != "/host/apps" {
		t.Errorf("hostpath: %s %v", message, result)
	}
	if message := call(m.HandleHostPath, "GET", url.Values{"path": {"user:/x"}}, nil); message == "" {
		t.Errorf("an unknown folder was found")
	}
	folder := filepath.Join(t.TempDir(), "new")
	if message := call(m.HandleSettings, "POST", url.Values{"csrft": {"good"}, "datafolder": {folder}}, nil); message != "" || m.DataFolder() != folder {
		t.Errorf("settings: %s %s", message, m.DataFolder())
	}
	detail := AppDetail{}
	call(m.HandleApp, "GET", url.Values{"source": {source}, "app": {"power"}}, &detail)
	if len(detail.Access) != 1 || detail.Access[0].Kind != accessPrivileged {
		t.Errorf("access = %+v", detail.Access)
	}
}
