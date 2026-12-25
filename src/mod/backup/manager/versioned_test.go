package manager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
)

func versionedEnv(t *testing.T) *env {
	e := newEnv(t)
	e.m.opts.Argon2 = crypto.Argon2Params{Time: 1, Memory: 8 << 10, Threads: 1}
	return e
}

func (e *env) versionedJob(name, src, dst string, encrypted bool) Job {
	j := e.job(name, src, dst)
	j.Kind = KindVersioned
	j.Versioned = DefaultVersioned()
	j.Versioned.Encrypted = encrypted
	if encrypted {
		j.Passphrase = "correct horse"
	}
	return j
}

func (e *env) snapshots(id string) []*repo.Snapshot {
	e.t.Helper()
	r, release, err := e.m.Repository(context.Background(), id)
	if err != nil {
		e.t.Fatalf("Repository: %v", err)
	}
	defer release()
	snaps, err := r.Snapshots(context.Background())
	if err != nil {
		e.t.Fatal(err)
	}
	return snaps
}

func TestVersionedJob(t *testing.T) {
	for _, encrypted := range []bool{false, true} {
		e := versionedEnv(t)
		e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a", "trip/b.jpg": "photo b"})
		// A restored copy is named after the date of the version it holds.
		fi, err := os.Stat(e.host.path("user", "Photos/a.jpg"))
		if err != nil {
			t.Fatal(err)
		}
		copyName := "user:/Photos/a (" + fi.ModTime().UTC().Format("2006-01-02") + ").jpg"
		v := e.add(e.versionedJob("Photos", "user:/Photos", "usb:/Backup", encrypted))
		if (v.RecoveryKit != "") != encrypted {
			t.Fatalf("encrypted %v: recovery kit %q", encrypted, v.RecoveryKit)
		}
		// The job never carries its passphrase.
		if got, _ := e.m.Job(v.ID); got.Passphrase != "" || got.RecoveryKit != "" {
			t.Error("the job kept its secret")
		}
		rec := e.runNow(v.ID)
		if rec.Status != "ok" || rec.Snapshot == "" || rec.Stats == nil || rec.Stats.Files != 2 || rec.Counts.Copied != 2 {
			t.Fatalf("encrypted %v: first run %+v %v", encrypted, rec, rec.Error)
		}
		if rec.Prune != nil {
			t.Error("a new job pruned at once")
		}
		e.host.writeFiles(t, "user:/Photos", map[string]string{"a.jpg": "photo a, edited"})
		e.clk.add(time.Hour)
		rec = e.runNow(v.ID)
		if rec.Status != "ok" || rec.Counts.Replaced != 1 {
			t.Errorf("second run %+v", rec)
		}
		snaps := e.snapshots(v.ID)
		if len(snaps) != 2 || snaps[1].ID.String() != rec.Snapshot || snaps[1].Job != v.ID || snaps[1].Source != "user:/Photos" {
			t.Fatalf("snapshots %+v", snaps)
		}

		// Restore the first version next to the current one.
		if err := e.m.RestoreNow(v.ID, RestoreRequest{Snapshot: snaps[0].ID.String(), Paths: []string{"a.jpg"}, To: "user:/Photos", User: "alice"}); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		rec = e.lastRun(v.ID)
		if rec.Task != TaskRestore || rec.Status != "ok" || rec.Restore == nil || rec.Restore.Renamed != 1 {
			t.Fatalf("restore %+v %s", rec, rec.Error)
		}
		got, _ := e.host.read(t, copyName)
		if got != "photo a" {
			t.Errorf("restored copy holds %q", got)
		}
		if st, _ := e.m.Job(v.ID); st.State.LastStatus != "ok" || st.State.LastRun == rec.Key {
			t.Errorf("a restore changed the job's status: %+v", st.State)
		}
		// Restoring into the backup folder is refused.
		if err := e.m.RestoreNow(v.ID, RestoreRequest{Snapshot: "latest", To: "usb:/Backup/x", User: "alice"}); err == nil {
			t.Error("a restore into the backup folder was queued")
		}

		// A full check finds nothing; damage is found.
		if err := e.m.VerifyNow(v.ID, true); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		rec = e.lastRun(v.ID)
		if rec.Status != StatusVerified || rec.Check == nil || rec.Check.PacksRead == 0 {
			t.Errorf("check %+v %s", rec, rec.Error)
		}
		idx, _ := filepath.Glob(filepath.Join(e.host.path("usb", "Backup"), ".arozbackup", "index", "*"))
		for _, f := range idx {
			os.Remove(f)
		}
		e.m.VerifyNow(v.ID, false)
		e.waitIdle(v.ID)
		if rec = e.lastRun(v.ID); rec.Status != StatusDamaged {
			t.Errorf("check without index: %s", rec.Status)
		}
		if err := e.m.RepairNow(v.ID); err != nil {
			t.Fatal(err)
		}
		e.waitIdle(v.ID)
		if rec = e.lastRun(v.ID); rec.Task != TaskRepair || rec.Status != "ok" || rec.Fix == nil || rec.Fix.Files == 0 || rec.Fix.Restored == 0 {
			t.Errorf("repair %+v %s", rec, rec.Error)
		}
		if st, _ := e.m.Job(v.ID); st.Health.Level != "ok" {
			t.Errorf("health after the repair: %+v", st.Health)
		}
		e.m.VerifyNow(v.ID, true)
		e.waitIdle(v.ID)
		if rec = e.lastRun(v.ID); rec.Status != StatusVerified {
			t.Errorf("check after repair: %s %+v", rec.Status, rec.Check)
		}
	}
}

func TestVersionedRetentionAndPrune(t *testing.T) {
	e := versionedEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	j := e.versionedJob("Docs", "user:/Docs", "usb:/Docs", false)
	j.Versioned.Retention = repo.Policy{Last: 2}
	v := e.add(j)
	for i := 0; i < 4; i++ {
		e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": strings.Repeat("x", i+1)})
		e.clk.add(time.Hour)
		rec := e.runNow(v.ID)
		if rec.Status != "ok" {
			t.Fatalf("run %d: %+v", i, rec)
		}
		if want := max(0, i-1); i > 0 && rec.Forgotten != 1 && want > 0 {
			t.Errorf("run %d removed %d snapshots", i, rec.Forgotten)
		}
	}
	if n := len(e.snapshots(v.ID)); n != 2 {
		t.Errorf("%d snapshots kept, want 2", n)
	}
	// A week later the run prunes.
	e.clk.add(8 * 24 * time.Hour)
	rec := e.runNow(v.ID)
	if rec.Prune == nil {
		t.Fatalf("no prune after a week: %+v", rec.Warnings)
	}
	st, _ := e.m.Job(v.ID)
	if !st.State.LastPrune.Equal(rec.Finished) {
		t.Errorf("last prune %v, run finished %v", st.State.LastPrune, rec.Finished)
	}
	e.clk.add(time.Hour)
	if rec := e.runNow(v.ID); rec.Prune != nil {
		t.Error("pruned again an hour later")
	}
}

func TestVersionedSuspectRun(t *testing.T) {
	e := versionedEnv(t)
	files := map[string]string{}
	for i := 0; i < 40; i++ {
		files[strings.Repeat("d", i%5+1)+"/"+string(rune('a'+i%26))+string(rune('a'+i/26))+".txt"] = strings.Repeat("plain text words ", 200)
	}
	e.host.writeFiles(t, "user:/Docs", files)
	j := e.versionedJob("Docs", "user:/Docs", "usb:/Docs", false)
	j.Notify = NotifyAlways
	v := e.add(j)
	good := e.runNow(v.ID)
	// Delete most files: the deletion guard trips.
	n := 0
	for name := range files {
		if n++; n > 30 {
			break
		}
		os.Remove(filepath.Join(e.host.path("user", "Docs"), filepath.FromSlash(name)))
	}
	e.clk.add(time.Hour)
	rec := e.runNow(v.ID)
	if rec.Status != StatusSuspect || !rec.Guard.Tripped() || rec.Forgotten != 0 {
		t.Fatalf("suspect run %+v", rec)
	}
	if len(e.m.Pending(nil)) != 0 {
		t.Error("a versioned run waited for a decision")
	}
	snaps := e.snapshots(v.ID)
	if !snaps[0].Pinned || snaps[0].ID.String() != good.Snapshot || !snaps[1].Suspect {
		t.Errorf("pins %v %v", snaps[0].Pinned, snaps[1].Suspect)
	}
	if st, _ := e.m.Job(v.ID); st.Health.Code != "suspect" {
		t.Errorf("health %+v", st.Health)
	}
	found := false
	for _, title := range e.host.noticeTitles() {
		found = found || title == "A backup found something alarming"
	}
	if !found {
		t.Errorf("notices %v", e.host.noticeTitles())
	}
}

func TestVersionedSecrets(t *testing.T) {
	ctx := context.Background()
	e := versionedEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	j := e.versionedJob("Docs", "user:/Docs", "usb:/Docs", true)
	j.Passphrase = "short"
	if _, err := e.m.Add(ctx, j); err == nil || !strings.Contains(err.Error(), "at least 8") {
		t.Errorf("a short passphrase: %v", err)
	}
	j.Passphrase = "correct horse"
	v := e.add(j)
	kit := v.RecoveryKit
	e.runNow(v.ID)

	// The secret is sealed: neither the database nor the job holds it.
	db, _ := os.ReadFile(filepath.Join(e.m.opts.DataDir, "backup.db"))
	if strings.Contains(string(db), "correct horse") {
		t.Error("the passphrase is in the database in plain text")
	}

	// A new passphrase, then a new kit.
	if err := e.m.ChangePassphrase(ctx, v.ID, "battery staple"); err != nil {
		t.Fatal(err)
	}
	if rec := e.runNow(v.ID); rec.Status != "ok" {
		t.Errorf("run after a passphrase change: %+v", rec.Error)
	}
	kit2, err := e.m.NewRecoveryKit(ctx, v.ID)
	if err != nil || kit2 == kit || !strings.Contains(kit2, "Recovery key:") {
		t.Fatalf("NewRecoveryKit: %v", err)
	}

	// Lose the sealing key: runs fail until the passphrase is entered again.
	os.Remove(filepath.Join(e.m.opts.DataDir, secretKeyFile))
	e.m.seal, _ = openSealer(e.m.opts.DataDir)
	if rec := e.runNow(v.ID); rec.Status != "failed" || !strings.Contains(rec.Error, "enter it again") {
		t.Errorf("run without a usable secret: %s %s", rec.Status, rec.Error)
	}
	if err := e.m.SetSecret(ctx, v.ID, "correct horse", ""); err == nil {
		t.Error("the old passphrase was accepted")
	}
	if err := e.m.SetSecret(ctx, v.ID, "", kit); err == nil {
		t.Error("the old kit was accepted")
	}
	if err := e.m.SetSecret(ctx, v.ID, "", kit2); err != nil {
		t.Fatal(err)
	}
	if rec := e.runNow(v.ID); rec.Status != "ok" {
		t.Errorf("run with the kit saved: %s %s", rec.Status, rec.Error)
	}

	// Removing the job keeps the backup; adding it again adopts it.
	if err := e.m.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	in, err := e.m.Inspect(ctx, "alice", "usb:/Docs", "", "")
	if err != nil || !in.Encrypted || in.Unlocked || in.Snapshots != 3 {
		t.Fatalf("Inspect locked: %+v %v", in, err)
	}
	in, err = e.m.Inspect(ctx, "alice", "usb:/Docs", "battery staple", "")
	if err != nil || !in.Unlocked || in.Latest == nil || in.Latest.Source != "user:/Docs" {
		t.Fatalf("Inspect unlocked: %+v %v", in, err)
	}
	j2 := e.versionedJob("Docs again", "user:/Docs", "usb:/Docs", true)
	j2.Passphrase = ""
	if _, err := e.m.Add(ctx, j2); err == nil || !strings.Contains(err.Error(), "enter its passphrase") {
		t.Errorf("adopting without a secret: %v", err)
	}
	j2.Passphrase = "wrong one!"
	if _, err := e.m.Add(ctx, j2); err == nil {
		t.Error("adopting with a wrong passphrase worked")
	}
	j2.Passphrase = ""
	j2.RecoveryKit = kit2
	v2, err := e.m.Add(ctx, j2)
	if err != nil {
		t.Fatal(err)
	}
	if v2.RecoveryKit != "" {
		t.Error("adopting showed a recovery kit")
	}
	if n := len(e.snapshots(v2.ID)); n != 3 {
		t.Errorf("the adopted backup shows %d snapshots", n)
	}
	if rec := e.runNow(v2.ID); rec.Status != "ok" || rec.Counts.Unchanged != 1 {
		t.Errorf("run of the adopted backup: %+v %s", rec.Counts, rec.Error)
	}
}

func TestVersionedUpdateRules(t *testing.T) {
	ctx := context.Background()
	e := versionedEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	v := e.add(e.versionedJob("Docs", "user:/Docs", "usb:/Docs", false))
	j := v.Job
	j.Kind = KindMirror
	if _, err := e.m.Update(ctx, j); err == nil {
		t.Error("a versioned job became a mirror")
	}
	j = v.Job
	j.Versioned.Encrypted = true
	if _, err := e.m.Update(ctx, j); err == nil {
		t.Error("encryption was turned on")
	}
	j = v.Job
	j.Versioned.Retention = repo.Policy{Daily: 3}
	got, err := e.m.Update(ctx, j)
	if err != nil || got.Versioned.Retention.Daily != 3 {
		t.Errorf("a retention change: %v", err)
	}
	// A mirror backup folder is not adopted as versioned, and back.
	e.host.writeFiles(t, "user:/Other", map[string]string{"b.txt": "b"})
	e.add(e.job("Mirror", "user:/Other", "usb:/Mirror"))
	if _, err := e.m.Add(ctx, e.versionedJob("V", "user:/Other", "usb:/Mirror2", false)); err != nil {
		t.Fatal(err)
	}
	vj := e.versionedJob("V2", "user:/Docs", "usb:/Mirror", false)
	vj.UseNonEmpty = true
	if _, err := e.m.Add(ctx, vj); err == nil {
		t.Error("a versioned job used a mirror's folder")
	}
	if _, err := e.m.Add(ctx, e.job("M2", "user:/Docs", "usb:/Docs")); err == nil {
		t.Error("a mirror job used a repository's folder")
	}
	if err := e.m.RestoreNow(v.ID, RestoreRequest{Snapshot: "latest", To: "user:/Out", User: "alice", Conflict: "merge"}); err == nil {
		t.Error("an unknown conflict policy was accepted")
	}
	if _, _, err := e.m.Repository(ctx, "nope"); !errors.Is(err, ErrNoJob) {
		t.Errorf("Repository of a missing job: %v", err)
	}
}
