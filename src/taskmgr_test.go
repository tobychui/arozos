package main

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/agi"
	"imuslab.com/arozos/mod/info/perfmon"
	"imuslab.com/arozos/mod/info/procinfo"
	module "imuslab.com/arozos/mod/modules"
)

func TestScriptOwner(t *testing.T) {
	cases := []struct{ in, folder, name string }{
		{"./web/Photo/backend/list.agi", "Photo", "backend/list.agi"},
		{"web/Photo/init.agi", "Photo", "init.agi"},
		{`web\Backup Center\x.agi`, "Backup Center", "x.agi"},
		{"web/loose.agi", "", "loose.agi"},
		{"/media/disk1/users/alice/Desktop/job.agi", "", "job.agi"},
		{`C:\arozos\files\users\alice\job.js`, "", "job.js"},
		{"web/../system/secret.agi", "", "secret.agi"},
		{"<direct>", "", "<direct>"},
	}
	for _, c := range cases {
		if folder, name := scriptOwner(c.in); folder != c.folder || name != c.name {
			t.Errorf("scriptOwner(%q) = %q, %q", c.in, folder, name)
		}
	}
}

func TestDescribeScripts(t *testing.T) {
	modules := []*module.ModuleInfo{
		{Name: "Photos", IconPath: "Photo/icon.png", StartDir: "Photo/index.html", SourceFolder: "web/Photo"},
		{Name: "Docs", IconPath: "Office/docs.png", SourceFolder: "web/Office"},
		{Name: "Sheets", IconPath: "Office/sheets.png", SourceFolder: "web/Office"},
		{Name: "Docker Manager", IconPath: "DockerManager/icon.svg", StartDir: "DockerManager/index.html"},
	}
	got := describeScripts([]agi.VMInfo{
		{ScriptFile: "web/Photo/a.agi", CPU: 100}, {ScriptFile: "web/Office/b.agi", CPU: -1}, {ScriptFile: "web/DockerManager/c.agi"},
		{ScriptFile: "web/Gone/d.agi"}, {ScriptFile: "/disk1/users/bob/e.agi"},
	}, modules, 8)
	want := []taskScript{
		{App: "Photos", AppIcon: "Photo/icon.png", VMInfo: agi.VMInfo{ScriptFile: "a.agi", CPU: 12.5}},
		{App: "Office", AppIcon: "Office/docs.png", VMInfo: agi.VMInfo{ScriptFile: "b.agi", CPU: -1}},
		{App: "Docker Manager", AppIcon: "DockerManager/icon.svg", VMInfo: agi.VMInfo{ScriptFile: "c.agi"}},
		{App: "Gone", VMInfo: agi.VMInfo{ScriptFile: "d.agi"}},
		{VMInfo: agi.VMInfo{ScriptFile: "e.agi"}},
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("%d: %+v, want %+v", i, got[i], want[i])
		}
	}
	if js, _ := json.Marshal(describeScripts(nil, nil, 0)); string(js) != "[]" {
		t.Errorf("nothing running = %s", js)
	}
}

func TestTaskHostList(t *testing.T) {
	got := taskHostList([]procinfo.Process{
		{PID: 0, Name: "System Idle Process"},
		{PID: 7, Name: "a", CPU: 200, Private: 5, RSS: 9, Command: strings.Repeat("é", 400)},
		{PID: 8, Name: "b"},
	}, 4, 8)
	if len(got) != 2 || got[0].CPU != 50 || got[0].Memory != 5 || got[0].Self || !got[1].Self {
		t.Errorf("got %+v", got)
	}
	if n := len(got[0].Command); n > maxTaskCommand+3 || !strings.HasSuffix(got[0].Command, "é...") {
		t.Errorf("command of %d bytes: %q", n, got[0].Command)
	}
	if got := taskHostList([]procinfo.Process{{PID: 1, CPU: 10}}, 0, 0); got[0].CPU != 10 {
		t.Errorf("with an unknown number of processors: %v", got[0].CPU)
	}
}

func TestFactsForUsers(t *testing.T) {
	facts := perfmon.Facts{Disks: []perfmon.DiskFact{{ID: "sda", Volumes: []string{"/srv"}}}, Nets: []perfmon.NetFact{{ID: "eth0", MAC: "aa", Addresses: []string{"10.0.0.1"}}}}
	if got := factsFor(facts, true); len(got.Disks[0].Volumes) != 1 || got.Nets[0].MAC != "aa" {
		t.Errorf("an administrator gets %+v", got)
	}
	got := factsFor(facts, false)
	if len(got.Disks[0].Volumes) != 0 || got.Nets[0].MAC != "" || len(got.Nets[0].Addresses) != 0 || got.Disks[0].ID != "sda" {
		t.Errorf("a user gets %+v", got)
	}
	if facts.Nets[0].MAC != "aa" || len(facts.Disks[0].Volumes) != 1 {
		t.Error("the shared facts were changed")
	}
}

func TestSendCompressedJSON(t *testing.T) {
	long := map[string]string{"text": strings.Repeat("abc", 1000)}
	cases := []struct {
		name, accept string
		value        interface{}
		compressed   bool
	}{
		{"long", "gzip, deflate", long, true},
		{"short", "gzip", "x", false},
		{"a browser that cannot", "", long, false},
	}
	for _, c := range cases {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("Accept-Encoding", c.accept)
		w := httptest.NewRecorder()
		sendCompressedJSON(w, r, c.value)
		body := io.Reader(w.Body)
		if got := w.Header().Get("Content-Encoding") == "gzip"; got != c.compressed {
			t.Errorf("%s: compressed %v", c.name, got)
		} else if got {
			z, err := gzip.NewReader(w.Body)
			if err != nil {
				t.Fatal(err)
			}
			body = z
		}
		got, _ := io.ReadAll(body)
		if want, _ := json.Marshal(c.value); string(got) != string(want) {
			t.Errorf("%s: the answer does not match", c.name)
		}
	}
}

func TestDeviceManagerAvailable(t *testing.T) {
	cases := []struct {
		goos    string
		allowed bool
		want    bool
	}{{"windows", true, true}, {"linux", true, true}, {"linux", false, false}, {"darwin", true, true}, {"darwin", false, false}, {"freebsd", true, false}}
	for _, c := range cases {
		if got := deviceManagerAvailable(c.goos, c.allowed); got != c.want {
			t.Errorf("%s, %v: %v", c.goos, c.allowed, got)
		}
	}
}
