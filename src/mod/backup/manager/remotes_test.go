package manager

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tobychui/smbsrv"
	"github.com/tobychui/smbsrv/localfs"
	"golang.org/x/net/webdav"

	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/netguard"
)

const (
	smbUser = "backup"
	smbPass = "smb password"
	davUser = "nas"
	davPass = "dav password"
)

// startSMB shares a temporary folder as "data"; mirrors can use it.
func startSMB(t *testing.T) (remote.Config, string) {
	t.Helper()
	dir := t.TempDir()
	share, err := localfs.New(localfs.Config{Name: "data", Path: dir, NoStreams: true})
	if err != nil {
		t.Fatal(err)
	}
	hash := smbsrv.NTHash(smbPass)
	be, err := localfs.NewBackend(localfs.Options{
		Lookup: func(name string) (string, []byte, bool) {
			if strings.EqualFold(name, smbUser) {
				return smbUser, hash, true
			}
			return "", nil, false
		},
		Shares: func(string) []smbsrv.Share { return []smbsrv.Share{share} },
	})
	if err != nil {
		t.Fatal(err)
	}
	srv, err := smbsrv.New(smbsrv.Config{
		Address: "127.0.0.1:0", ServerName: "AROZTEST", Backend: be,
		LoginDelay: time.Millisecond, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { srv.Close() })
	host, port, _ := net.SplitHostPort(srv.Addr().String())
	c := remote.Config{Scheme: "smb", Host: host, User: smbUser, Path: "data/arozos"}
	fmt.Sscan(port, &c.Port)
	return c, filepath.Join(dir, "arozos")
}

// startDAV shares a temporary folder over WebDAV, which keeps no times.
func startDAV(t *testing.T, useTLS bool) (remote.Config, string, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	dav := &webdav.Handler{FileSystem: webdav.Dir(dir), LockSystem: webdav.NewMemLS()}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != davUser || p != davPass {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		dav.ServeHTTP(w, r)
	}))
	srv.Config.ErrorLog = log.New(io.Discard, "", 0)
	scheme := "webdav"
	if useTLS {
		srv.StartTLS()
		scheme = "webdavs"
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	c := remote.Config{Scheme: scheme, Host: host, User: davUser, Path: "/backups"}
	fmt.Sscan(port, &c.Port)
	return c, filepath.Join(dir, "backups"), srv
}

func (e *env) addRemote(owner, name string, cfg remote.Config, pass string, shared bool, quota int64) RemoteView {
	e.t.Helper()
	v, err := e.m.AddRemote(context.Background(), Remote{Owner: owner, Name: name, Config: cfg, Shared: shared, Quota: quota}, remote.Secret{Password: pass})
	if err != nil {
		e.t.Fatalf("AddRemote: %v", err)
	}
	return v
}

func TestRemoteMirror(t *testing.T) {
	e := newEnv(t)
	cfg, dir := startSMB(t)
	r := e.addRemote("alice", "NAS", cfg, smbPass, false, 0)
	if !r.KeepsTimes || !r.Mine || !r.HasSecret || r.URL == "" || r.Kind != "smb" {
		t.Fatalf("view %+v", r)
	}
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "alpha", "sub/b.txt": "beta"})
	v := e.add(e.job("Docs", "user:/Docs", RemotePrefix+r.ID+"/laptop"))
	if rec := e.runNow(v.ID); rec.Status != "ok" || rec.Counts.Copied != 2 {
		t.Fatalf("run %+v %s", rec, rec.Error)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "laptop", "sub", "b.txt")); err != nil || string(b) != "beta" {
		t.Fatalf("file on the server: %q %v", b, err)
	}
	// A second run copies nothing: times survived the trip.
	if rec := e.runNow(v.ID); rec.Status != "ok" || rec.Counts.Copied != 0 {
		t.Fatalf("second run %s %s %v %+v", rec.Status, rec.Error, rec.Warnings, rec.Counts)
	}
	if err := e.m.VerifyNow(v.ID, false); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if rec := e.lastRun(v.ID); rec.Status != StatusVerified {
		t.Fatalf("verify %s %s", rec.Status, rec.Error)
	}
	// Marking damage rewrites the hash list it reads, which SMB refuses
	// while the old one is open.
	damaged := filepath.Join(dir, "laptop", "a.txt")
	fi, err := os.Stat(damaged)
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(damaged, []byte("ALPHA"), 0o644)
	os.Chtimes(damaged, fi.ModTime(), fi.ModTime())
	if err := e.m.VerifyNow(v.ID, true); err != nil {
		t.Fatal(err)
	}
	e.waitIdle(v.ID)
	if rec := e.lastRun(v.ID); rec.Verify == nil || rec.Verify.Marked != 1 {
		t.Fatalf("verify -mark %s %s %+v", rec.Status, rec.Error, rec.Verify)
	}
	if err := e.m.RemoveRemote(r.ID); err == nil || !strings.Contains(err.Error(), "Docs") {
		t.Fatalf("RemoveRemote with a job = %v", err)
	}
	// A wrong saved password fails the run with a clear message.
	bad := r.Remote
	if _, err := e.m.UpdateRemote(context.Background(), "alice", bad, &remote.Secret{Password: "wrong"}); err == nil {
		t.Fatal("UpdateRemote accepted a wrong password")
	}
	if err := e.m.Remove(v.ID); err != nil {
		t.Fatal(err)
	}
	if err := e.m.RemoveRemote(r.ID); err != nil {
		t.Fatal(err)
	}
	if len(e.m.Remotes("alice")) != 0 || e.m.st.db.KeyExists(tableSecrets, remoteSecretKey(r.ID)) {
		t.Fatal("the remote or its secret stayed")
	}
}

func TestRemoteVersionedOverWebDAV(t *testing.T) {
	e := versionedEnv(t)
	cfg, dir, _ := startDAV(t, false)
	r := e.addRemote("alice", "Cloud", cfg, davPass, false, 0)
	if r.KeepsTimes {
		t.Fatal("WebDAV should not keep times")
	}
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "alpha"})
	if _, err := e.m.Add(context.Background(), e.job("Mirror", "user:/Docs", RemotePrefix+r.ID+"/m")); err == nil || !strings.Contains(err.Error(), "modification times") {
		t.Fatalf("a mirror on WebDAV = %v", err)
	}
	v := e.add(e.versionedJob("Docs", "user:/Docs", RemotePrefix+r.ID+"/docs", true))
	if rec := e.runNow(v.ID); rec.Status != "ok" || rec.Snapshot == "" {
		t.Fatalf("run %+v %s", rec, rec.Error)
	}
	if _, err := os.Stat(filepath.Join(dir, "docs", ".arozbackup", "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if len(e.snapshots(v.ID)) != 1 {
		t.Fatal("no snapshot")
	}
	// Inspect finds the backup at a remote path, as for import.
	in, err := e.m.Inspect(context.Background(), "alice", RemotePrefix+r.ID+"/docs", "", "")
	if err != nil || !in.Encrypted || in.UsedBy != "Docs" {
		t.Fatalf("Inspect = %+v, %v", in, err)
	}
}

func TestSharedRemote(t *testing.T) {
	e := versionedEnv(t)
	cfg, dir, _ := startDAV(t, false)
	shared := e.addRemote("admin", "Office NAS", cfg, davPass, true, 1<<20)
	private := e.addRemote("admin", "Admin only", cfg, davPass, false, 0)

	// Bob sees the shared one, without its address or account.
	list := e.m.Remotes("bob")
	if len(list) != 1 || list[0].ID != shared.ID || list[0].Mine || list[0].URL != "" || list[0].Config.Host != "" || list[0].Config.User != "" {
		t.Fatalf("bob sees %+v", list)
	}
	if _, ok := e.m.Remote(private.ID, "bob"); ok {
		t.Fatal("bob sees a private remote")
	}

	e.host.writeFiles(t, "bob:/Docs", map[string]string{"a.txt": strings.Repeat("b", 2000)})
	e.host.writeFiles(t, "carol:/Docs", map[string]string{"a.txt": "carol"})
	jb := e.versionedJob("Bob docs", "bob:/Docs", RemotePrefix+shared.ID+"/docs", false)
	jb.Owner = "bob"
	vb := e.add(jb)
	// Carol may use the same folder name: hers is elsewhere.
	jc := e.versionedJob("Carol docs", "carol:/Docs", RemotePrefix+shared.ID+"/docs", false)
	jc.Owner = "carol"
	vc := e.add(jc)
	// Bob cannot use the private one, nor climb out of his folder.
	jp := jb
	jp.Target = RemotePrefix + private.ID + "/x"
	if _, err := e.m.Add(context.Background(), jp); !errors.Is(err, ErrNoRemote) {
		t.Fatalf("bob on a private remote: %v", err)
	}
	jp.Target = RemotePrefix + shared.ID + "/../carol/docs"
	if _, err := e.m.Add(context.Background(), jp); err == nil {
		t.Fatal("a target with .. was accepted")
	}

	if rec := e.runNow(vb.ID); rec.Status != "ok" {
		t.Fatalf("bob's run: %s", rec.Error)
	}
	if rec := e.runNow(vc.ID); rec.Status != "ok" {
		t.Fatalf("carol's run: %s", rec.Error)
	}
	for _, u := range []string{"bob", "carol"} {
		if _, err := os.Stat(filepath.Join(dir, "users", u, "docs", ".arozbackup", "manifest.json")); err != nil {
			t.Fatalf("%s's backup is not in users/%s: %v", u, u, err)
		}
	}
	used := e.m.RemoteUsage(shared.ID, "bob")
	if used <= 0 {
		t.Fatalf("bob's usage = %d", used)
	}
	if v, _ := e.m.Remote(shared.ID, "bob"); v.Used != used || v.Jobs != 1 {
		t.Fatalf("bob's view %+v", v)
	}

	// The quota stops a run that would go over it.
	sv := shared.Remote
	sv.Quota = used + 10
	if _, err := e.m.UpdateRemote(context.Background(), "admin", sv, nil); err != nil {
		t.Fatal(err)
	}
	e.host.writeFiles(t, "bob:/Docs", map[string]string{"big.bin": strings.Repeat("x", 300000)})
	if rec := e.runNow(vb.ID); rec.Status == "ok" || !strings.Contains(rec.Error, "space on the backup server") {
		t.Fatalf("a run over the quota: %s %s", rec.Status, rec.Error)
	}

	// Unsharing stops other users' runs; the owner's own folder is the root.
	sv.Shared = false
	if _, err := e.m.UpdateRemote(context.Background(), "admin", sv, nil); err != nil {
		t.Fatal(err)
	}
	if rec := e.runNow(vc.ID); rec.Status == "ok" || !strings.Contains(rec.Error, "no longer shared") {
		t.Fatalf("a run after unsharing: %s %s", rec.Status, rec.Error)
	}
}

func TestRemoteSecretsStaySealed(t *testing.T) {
	e := newEnv(t)
	cfg, _, _ := startDAV(t, false)
	r := e.addRemote("alice", "Cloud", cfg, davPass, false, 0)
	if sec, err := e.m.remoteSecret(r.ID); err != nil || sec.Password != davPass {
		t.Fatalf("remoteSecret = %+v, %v", sec, err)
	}
	// The secret is bound to its remote: copied to another key it does
	// not open.
	var sealed string
	e.m.st.db.Read(tableSecrets, remoteSecretKey(r.ID), &sealed)
	var sec remote.Secret
	if err := e.m.seal.openValue(remoteSecretKey("other"), sealed, &sec); err == nil {
		t.Fatal("a sealed secret opened under another key")
	}
	e.m.Close()
	b, err := os.ReadFile(filepath.Join(e.m.opts.DataDir, "backup.db"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), davPass) {
		t.Fatal("the password is in backup.db in plain text")
	}
}

func TestRemoteDialer(t *testing.T) {
	refused := &netguard.BlockedAddressError{Host: "127.0.0.1"}
	h := newTestHost(t)
	m, err := New(Options{
		DataDir: filepath.Join(t.TempDir(), "backup"), Host: h, Tick: time.Hour,
		Dial: func(user string) DialFunc {
			if user == "admin" {
				return nil
			}
			return func(context.Context, string, string) (net.Conn, error) { return nil, refused }
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	cfg, _, _ := startDAV(t, false)
	ctx := context.Background()
	if _, err := m.AddRemote(ctx, Remote{Owner: "bob", Name: "x", Config: cfg}, remote.Secret{Password: davPass}); err == nil || !strings.Contains(err.Error(), refused.Error()) {
		t.Fatalf("bob's remote on the LAN = %v", err)
	}
	// The refusal is shown as it is, not inside the request that met it.
	if res := m.TestRemote(ctx, "bob", "", cfg, remote.Secret{Password: davPass}); res.OK || res.Error != refused.Error() {
		t.Fatalf("TestRemote with a refusing dialer = %+v", res)
	}
	v, err := m.AddRemote(ctx, Remote{Owner: "admin", Name: "x", Config: cfg, Shared: true}, remote.Secret{Password: davPass})
	if err != nil {
		t.Fatal(err)
	}
	// Bob's runs on the admin's shared remote dial as the admin.
	s, err := m.openRemote(ctx, "bob", RemotePrefix+v.ID+"/b", true)
	if err != nil {
		t.Fatalf("bob on a shared remote: %v", err)
	}
	s.Close()
}

func TestTestRemoteConfirmsCertificate(t *testing.T) {
	e := newEnv(t)
	cfg, _, srv := startDAV(t, true)
	ctx := context.Background()
	res := e.m.TestRemote(ctx, "alice", "", cfg, remote.Secret{Password: davPass})
	if res.OK || res.Certificate == nil || res.Certificate.Fingerprint != remote.CertFingerprint(srv.Certificate()) {
		t.Fatalf("TestRemote = %+v", res)
	}
	if _, err := e.m.AddRemote(ctx, Remote{Owner: "alice", Name: "x", Config: cfg}, remote.Secret{Password: davPass}); err == nil || !strings.Contains(err.Error(), "confirm") {
		t.Fatalf("AddRemote without confirming = %v", err)
	}
	cfg.CertPin = res.Certificate.Fingerprint
	if res := e.m.TestRemote(ctx, "alice", "", cfg, remote.Secret{Password: davPass}); !res.OK {
		t.Fatalf("pinned TestRemote = %+v", res)
	}
	v := e.addRemote("alice", "x", cfg, davPass, false, 0)
	// Testing an edit without the password uses the saved one.
	if res := e.m.TestRemote(ctx, "alice", v.ID, cfg, remote.Secret{}); !res.OK {
		t.Fatalf("TestRemote with the saved password = %+v", res)
	}
	if res := e.m.TestRemote(ctx, "bob", v.ID, cfg, remote.Secret{}); res.OK {
		t.Fatal("bob tested with alice's saved password")
	}
	res = e.m.TestRemote(ctx, "alice", "", cfg, remote.Secret{Password: "wrong"})
	if res.OK || !strings.Contains(res.Error, "refused") {
		t.Fatalf("wrong password = %+v", res)
	}
}

func TestRemoteLimitAndRules(t *testing.T) {
	e := newEnv(t)
	cfg, _, _ := startDAV(t, false)
	r := e.addRemote("alice", "Cloud", cfg, davPass, false, 0)
	rv := r.Remote
	rv.Limit = 1000
	if _, err := e.m.UpdateRemote(context.Background(), "alice", rv, nil); err != nil {
		t.Fatal(err)
	}
	j := e.job("x", "user:/Docs", RemotePrefix+r.ID+"/x")
	j.Limit = 5000
	if got := e.m.engineOptions(&task{job: j, kind: TaskBackup}).Limit; got != 1000 {
		t.Errorf("limit = %d, want the remote's 1000", got)
	}
	if got := e.m.engineOptions(&task{job: j, kind: TaskRestore}).Limit; got != 5000 {
		t.Errorf("restore limit = %d, want the job's", got)
	}

	cases := []struct {
		name string
		job  Job
		want string
	}{
		{"remote source", e.job("x", RemotePrefix+r.ID+"/a", "usb:/b"), "drive of this server"},
		{"connected on a remote", func() Job {
			j := e.job("x", "user:/Docs", RemotePrefix+r.ID+"/x")
			j.Schedule = Schedule{Type: ScheduleConnected}
			return j
		}(), "not with backup servers"},
		{"no remote id", e.job("x", "user:/Docs", RemotePrefix), "not a folder"},
	}
	for _, c := range cases {
		c.job.normalize()
		if err := c.job.Validate(); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: Validate = %v, want %q", c.name, err, c.want)
		}
	}
}

func TestConnectedSchedule(t *testing.T) {
	e := newEnv(t)
	e.host.writeFiles(t, "user:/Docs", map[string]string{"a.txt": "a"})
	j := e.job("USB", "user:/Docs", "usb:/Backup")
	j.Schedule = Schedule{Type: ScheduleConnected}
	v := e.add(j)
	runs := func() int {
		e.waitIdle(v.ID)
		list, _ := e.m.Runs(v.ID, nil, 100)
		return len(list)
	}
	e.m.CheckSchedules() // there at start: counts as plugged in
	if n := runs(); n != 1 {
		t.Fatalf("%d runs after the first check, want 1", n)
	}
	if rec := e.lastRun(v.ID); rec.Trigger != TriggerConnected {
		t.Errorf("trigger %q", rec.Trigger)
	}
	e.clk.add(time.Hour)
	e.m.CheckSchedules()
	if n := runs(); n != 1 {
		t.Fatalf("%d runs while it stayed, want 1", n)
	}
	e.host.set(e.host.unplugged, "usb", true)
	e.m.CheckSchedules()
	e.host.set(e.host.unplugged, "usb", false)
	e.m.CheckSchedules()
	if n := runs(); n != 2 {
		t.Fatalf("%d runs after plugging in again, want 2", n)
	}
	// With an interval it runs again while it stays.
	j2, _ := e.m.Job(v.ID)
	jj := j2.Job
	jj.Schedule.Every = 60
	if _, err := e.m.Update(context.Background(), jj); err != nil {
		t.Fatal(err)
	}
	e.clk.add(61 * time.Minute)
	e.m.CheckSchedules()
	if n := runs(); n != 3 {
		t.Fatalf("%d runs after the interval, want 3", n)
	}
	// Another disk under the same id, without the backup, starts nothing.
	os.RemoveAll(e.host.path("usb", "Backup"))
	e.host.set(e.host.unplugged, "usb", true)
	e.m.CheckSchedules()
	e.host.set(e.host.unplugged, "usb", false)
	e.m.CheckSchedules()
	if n := runs(); n != 3 {
		t.Fatalf("%d runs after another disk appeared, want 3", n)
	}
}
