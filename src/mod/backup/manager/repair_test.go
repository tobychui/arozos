package manager

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/mirror"
)

// rot changes one byte of a file on disk and keeps its time.
func rot(t *testing.T, p string, at int) {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	b[at%len(b)] ^= 1
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, fi.ModTime(), fi.ModTime()); err != nil {
		t.Fatal(err)
	}
}

func (e *env) repairNow(id string) RunRecord {
	e.t.Helper()
	e.clk.add(time.Minute)
	if err := e.m.RepairNow(id); err != nil {
		e.t.Fatal(err)
	}
	e.waitIdle(id)
	rec := e.lastRun(id)
	if rec.Task != TaskRepair {
		e.t.Fatalf("the last run is a %s", rec.Task)
	}
	return rec
}

func (e *env) check(id string) RunRecord {
	e.t.Helper()
	e.clk.add(time.Minute)
	if err := e.m.VerifyNow(id, true); err != nil {
		e.t.Fatal(err)
	}
	e.waitIdle(id)
	return e.lastRun(id)
}

func (e *env) records(drive, folder string) []string {
	out, _ := filepath.Glob(filepath.Join(e.host.path(drive, folder), ".arozbackup", "recovery", "*.rec"))
	return out
}

func TestRepairMirrorJob(t *testing.T) {
	e := newEnv(t)
	files := map[string]string{}
	for i := range 5 {
		files[fmt.Sprintf("%d.txt", i)] = strings.Repeat(fmt.Sprintf("file %d ", i), 3000)
	}
	e.host.writeFiles(t, "data:/Docs", files)
	j := e.job("Docs", "data:/Docs", "usb:/Docs")
	j.Settings.Recovery = 10
	v := e.add(j)
	if rec := e.repairNow(v.ID); rec.Status != "ok" || rec.Fix == nil || len(rec.Warnings) == 0 {
		t.Errorf("repair before any run: %+v %s", rec.Fix, rec.Error)
	}
	if rec := e.runNow(v.ID); rec.Status != "ok" || len(rec.Warnings) > 0 {
		t.Fatalf("run: %s %s %v", rec.Status, rec.Error, rec.Warnings)
	}
	if len(e.records("usb", "Docs")) != 1 {
		t.Fatalf("records: %v", e.records("usb", "Docs"))
	}

	// Damage the source cannot help with: the file is gone there.
	e.host.writeFiles(t, "data:/Docs", map[string]string{"1.txt": "edited since"})
	rot(t, e.host.path("usb", "Docs/1.txt"), 100)
	if rec := e.check(v.ID); rec.Status != StatusDamaged {
		t.Errorf("check: %s", rec.Status)
	}
	if got, _ := e.m.Job(v.ID); got.Health.Code != "damaged" {
		t.Errorf("health: %+v", got.Health)
	}
	rec := e.repairNow(v.ID)
	if rec.Status != "ok" || rec.Fix.Damaged != 1 || rec.Fix.Repaired != 1 || !rec.Fix.Protected {
		t.Errorf("repair: %s %+v", rec.Error, rec.Fix)
	}
	if body, _ := e.host.read(t, "usb:/Docs/1.txt"); body != files["1.txt"] {
		t.Error("the copy is still damaged")
	}
	if got, _ := e.m.Job(v.ID); got.Health.Code == "damaged" {
		t.Errorf("health after the repair: %+v", got.Health)
	}

	// Turned off: the records go, and the source still helps.
	j = v.Job
	j.Settings.Recovery = 0
	v = e.update(j)
	e.clk.add(time.Minute)
	e.runNow(v.ID)
	if len(e.records("usb", "Docs")) != 0 {
		t.Error("the records were kept")
	}
	rot(t, e.host.path("usb", "Docs/2.txt"), 5)
	rot(t, e.host.path("usb", "Docs/3.txt"), 5)
	if err := os.Remove(e.host.path("data", "Docs/3.txt")); err != nil {
		t.Fatal(err)
	}
	rec = e.repairNow(v.ID)
	if rec.Status != "errors" || rec.Fix.Repaired != 1 || rec.Fix.Lost != 1 || len(rec.Fix.LostFiles) != 1 || rec.Fix.LostFiles[0].Path != "3.txt" {
		t.Errorf("repair without records: %s %+v", rec.Error, rec.Fix)
	}
	if got, _ := e.m.Job(v.ID); got.Health.Code != "damaged" {
		t.Errorf("health after a partial repair: %+v", got.Health)
	}

	j = v.Job
	j.Settings.Recovery = 3
	if _, err := e.m.Update(t.Context(), j); err == nil {
		t.Error("3 percent was taken")
	}
}

func (e *env) update(j Job) JobView {
	e.t.Helper()
	v, err := e.m.Update(e.t.Context(), j)
	if err != nil {
		e.t.Fatal(err)
	}
	return v
}

func TestRepairVersionedJob(t *testing.T) {
	for _, encrypted := range []bool{false, true} {
		e := versionedEnv(t)
		e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": strings.Repeat("photo a", 9999), "b.jpg": "photo b"})
		v := e.add(e.versionedJob("Photos", "user:/Photos", "usb:/Backup", encrypted))
		if v.Versioned.Recovery != 10 {
			t.Fatalf("a new job has %d percent", v.Versioned.Recovery)
		}
		if rec := e.runNow(v.ID); rec.Status != "ok" || len(rec.Warnings) > 0 {
			t.Fatalf("run: %s %s %v", rec.Status, rec.Error, rec.Warnings)
		}
		if len(e.records("usb", "Backup")) == 0 {
			t.Fatal("no records")
		}
		meta := filepath.Join(e.host.path("usb", "Backup"), ".arozbackup")
		find := func(pattern string) []string {
			out, _ := filepath.Glob(filepath.Join(meta, filepath.FromSlash(pattern)))
			return out
		}
		for _, p := range find("data/*/*.pack") {
			rot(t, p, 777)
		}
		for _, p := range find("keys/*.key") {
			rot(t, p, 50)
		}
		if rec := e.repairNow(v.ID); rec.Status != "ok" || rec.Fix.Repaired == 0 || rec.Fix.Repaired != rec.Fix.Damaged || encrypted != (rec.Fix.Restored > 0) {
			t.Errorf("encrypted %v: repair: %s %+v", encrypted, rec.Error, rec.Fix)
		}
		if rec := e.check(v.ID); rec.Status != StatusVerified {
			t.Errorf("encrypted %v: check: %s %s", encrypted, rec.Status, rec.Error)
		}

		// A damaged record is damage too, and a repair makes a new one.
		rot(t, e.records("usb", "Backup")[0], 2000)
		if rec := e.check(v.ID); rec.Status != StatusDamaged || rec.Verify.Damaged != 1 {
			t.Errorf("check with a damaged record: %s %+v", rec.Status, rec.Verify)
		}
		if rec := e.repairNow(v.ID); rec.Status != "ok" || rec.Fix.Restored != 1 {
			t.Errorf("repair of a record: %s %+v", rec.Error, rec.Fix)
		}

		// Off: the records and copies go with the next run.
		j := v.Job
		j.Versioned.Recovery = 0
		v = e.update(j)
		e.clk.add(time.Hour)
		e.runNow(v.ID)
		if left := find("recovery/*"); len(left) > 0 {
			t.Errorf("left: %v", left)
		}
		// Back on: everything that is there is covered.
		j.Versioned.Recovery = 20
		v = e.update(j)
		e.clk.add(time.Hour)
		e.runNow(v.ID)
		for _, p := range find("data/*/*.pack") {
			rot(t, p, 99)
		}
		if rec := e.repairNow(v.ID); rec.Status != "ok" || rec.Fix.Repaired != rec.Fix.Damaged || rec.Fix.Damaged == 0 {
			t.Errorf("encrypted %v: repair after turning it on again: %s %+v", encrypted, rec.Error, rec.Fix)
		}
	}
}

// A run writes a damaged manifest again by itself.
func TestRunHealsTheBackup(t *testing.T) {
	e := versionedEnv(t)
	e.host.writeFiles(t, "data:/Docs", map[string]string{"a.txt": "alpha"})
	m := e.job("Mirror", "data:/Docs", "usb:/Mirror")
	m.Settings.Recovery = 10
	mv := e.add(m)
	vv := e.add(e.versionedJob("Versions", "data:/Docs", "usb:/Versions", true))
	for _, tt := range []struct {
		id, folder string
		names      []string
	}{
		{mv.ID, "Mirror", []string{backup.ManifestName, mirror.SettingsName}},
		{vv.ID, "Versions", []string{backup.ManifestName}},
	} {
		e.runNow(tt.id)
		for _, n := range tt.names {
			if err := os.WriteFile(filepath.Join(e.host.path("usb", tt.folder), filepath.FromSlash(n)), []byte("\x00\x00"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		e.clk.add(time.Minute)
		rec := e.runNow(tt.id)
		if rec.Status != "ok" || len(rec.Warnings) != 1 || !strings.Contains(rec.Warnings[0], "repaired") {
			t.Errorf("%s: %s %s %v", tt.folder, rec.Status, rec.Error, rec.Warnings)
		}
	}
}

func TestRepairNotices(t *testing.T) {
	j := Job{ID: "x", Owner: "alice", Name: "Docs", Notify: NotifyNever}
	for _, tt := range []struct {
		rec         RunRecord
		level, want string
	}{
		{RunRecord{Status: "ok", Fix: &RepairSummary{Damaged: 2, Repaired: 2}}, "info", "Backup repaired"},
		{RunRecord{Status: "ok", Fix: &RepairSummary{}}, "info", "Backup checked"},
		{RunRecord{Status: "errors", Fix: &RepairSummary{Damaged: 2, Lost: 1}}, "warning", "Backup repaired in part"},
		{RunRecord{Status: "errors", Fix: &RepairSummary{Problems: []string{"x"}}}, "warning", "Backup repaired in part"},
		{RunRecord{Status: "failed", Error: "gone"}, "error", "Repair failed"},
		{RunRecord{Status: "canceled"}, "", ""},
	} {
		e := newEnv(t)
		tt.rec.Task = TaskRepair
		e.m.notifyRun(j, tt.rec)
		got := e.host.notices
		if tt.want == "" {
			if len(got) != 0 {
				t.Errorf("%s: %+v", tt.rec.Status, got)
			}
			continue
		}
		if len(got) != 1 || got[0].Title != tt.want || got[0].Level != tt.level {
			t.Errorf("%+v: %+v", tt.rec, got)
		}
	}
}
