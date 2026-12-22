package qemu

import (
	"bytes"
	"encoding/json"
	"errors"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type testEnv struct {
	m     *Manager
	fake  *fakePlatform
	base  string
	iso   string
	opts  Options
	files map[string]string // virtual paths the resolver knows besides the ISO
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	env := &testEnv{fake: newFakePlatform(t), base: shortTempDir(t), iso: writeISO(t, "CCCOMA_X64FRE_EN-US_DV9"), files: map[string]string{}}
	env.opts = Options{
		BaseDir: env.base,
		ResolveFile: func(owner, vpath string) (string, error) {
			if vpath == "user:/gone.iso" {
				return "", errors.New("the file does not exist")
			}
			if p, ok := env.files[vpath]; ok {
				return p, nil
			}
			return env.iso, nil
		},
		ResolveFolder: func(owner, vpath string) (string, error) {
			return filepath.Join(env.base, strings.TrimPrefix(vpath, "user:/")), nil
		},
		ReservedPorts: func() []int { return []int{8080} },
		Username:      func(http.ResponseWriter, *http.Request) (string, error) { return "admin", nil },
		CheckCSRF:     func(w http.ResponseWriter, r *http.Request) bool { return r.FormValue("csrft") == "ok" },
		platform:      env.fake,
	}
	m, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	env.m = m
	t.Cleanup(func() { m.Close(false, 0) })
	return env
}

func (env *testEnv) state(t *testing.T, id string) string {
	t.Helper()
	for _, s := range env.m.List() {
		if s.ID == id {
			return s.State
		}
	}
	t.Fatalf("VM %s not listed", id)
	return ""
}

func (env *testEnv) waitState(t *testing.T, id, want string) {
	t.Helper()
	last := ""
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if last = env.state(t, id); last == want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	for _, s := range env.m.List() {
		if s.ID == id {
			t.Fatalf("timed out waiting for state %s: still %s (error %q)", want, last, s.Error)
		}
	}
	t.Fatalf("timed out waiting for state %s", want)
}

func (env *testEnv) pid(id string) int {
	e, _ := env.m.entry(id)
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.pid
}

func TestCreateStartShutdown(t *testing.T) {
	env := newTestEnv(t)
	env.fake.host.Root, env.fake.host.RunAs = true, VMUser
	env.fake.runtimeBase, env.fake.reachable = filepath.Join(env.base, "rt"), true
	env.m.RefreshHost()

	cfg, err := env.m.Create(CreateRequest{Name: "Windows 11", OSType: "windows11", ISO: "user:/w.iso"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(env.base, "machines", "vm-"+cfg.ID)
	for _, f := range []string{"vm.json", "disk0.qcow2", "nvram.qcow2"} {
		if !fileExists(filepath.Join(dir, f)) {
			t.Errorf("%s missing from the VM folder", f)
		}
	}
	if cfg.Machine != "pc-q35-7.2" || cfg.CDROMs[0].Owner != "admin" || !cfg.TPM || !cfg.SecureBoot {
		t.Errorf("created config: %+v", cfg)
	}

	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	if env.state(t, cfg.ID) != StateRunning {
		t.Fatalf("not running after start")
	}
	l := env.fake.launches[0]
	if !l.Scope || l.Before != "arozos.service" || !hasPair(l.Args, "-runas", VMUser) {
		t.Errorf("root launch should be scoped, ordered and drop privileges: %+v", l)
	}
	if len(env.fake.tpms) != 1 || env.fake.tpms[0].RunAs != VMUser {
		t.Errorf("Windows 11 starts swtpm as %s: %+v", VMUser, env.fake.tpms)
	}
	if qmp := argAfter(l.Args, "-qmp"); !strings.HasPrefix(qmp, "unix:"+filepath.Join(env.base, "rt", cfg.ID)) {
		t.Errorf("as root the sockets live in the runtime folder: %s", qmp)
	}
	if err := env.m.Start(cfg.ID, false); err == nil {
		t.Errorf("starting twice must fail")
	}

	time.Sleep(1100 * time.Millisecond) // second sample for rates
	var st VMStatus
	for _, s := range env.m.List() {
		if s.ID == cfg.ID {
			st = s
		}
	}
	if st.MemoryUsed != 512<<20 || st.Accel != "kvm" || st.UptimeSec < 1 || len(st.Forwards) != 0 {
		t.Errorf("live status: %+v", st)
	}
	d, err := env.m.Get(cfg.ID)
	if err != nil || len(d.Disks) != 1 || d.Disks[0].VirtualSize == 0 {
		t.Errorf("Get: %+v, %v", d, err)
	}

	img, err := env.m.Screenshot(cfg.ID, 32)
	if err != nil {
		t.Fatal(err)
	}
	if p, err := png.Decode(bytes.NewReader(img)); err != nil || p.Bounds().Dx() != 32 {
		t.Errorf("screenshot not a 32 px PNG: %v", err)
	}

	if method, err := env.m.Shutdown(cfg.ID); err != nil || method != ShutdownACPI {
		t.Fatalf("shutdown without an agent presses the power button: %q %v", method, err)
	} else if err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StateOff)
	if fileExists(filepath.Join(env.m.runDirFor(cfg.ID), qmpSocketName)) {
		t.Errorf("run folder left behind")
	}
	if _, err := env.m.Screenshot(cfg.ID, 100); err != nil {
		t.Errorf("a powered off VM shows its last frame: %v", err)
	}
	if _, err := env.m.Shutdown(cfg.ID); err == nil {
		t.Errorf("shutting down a powered off VM must fail")
	}
}

func TestCrashPauseAndPowerOff(t *testing.T) {
	env := newTestEnv(t)
	cfg, err := env.m.Create(CreateRequest{Name: "Ubuntu", OSType: "ubuntu", DiskGiB: 10}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if l := len(env.fake.launches); l != 0 {
		t.Fatalf("create must not start QEMU")
	}
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	if env.fake.launches[0].Scope {
		t.Errorf("a non-root ArozOS does not use systemd scopes")
	}
	if hasPrefixPair(env.fake.launches[0].Args, "-runas", "") {
		t.Errorf("a non-root ArozOS does not drop privileges")
	}

	if err := env.m.Pause(cfg.ID); err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StatePaused)
	if err := env.m.Resume(cfg.ID); err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StateRunning)
	if err := env.m.Reset(cfg.ID); err != nil {
		t.Fatal(err)
	}

	appendLog(filepath.Join(env.base, "machines", "vm-"+cfg.ID, "logs", "qemu.log"), "qemu: KVM internal error. Suberror: 1")
	env.fake.crash(env.pid(cfg.ID))
	env.waitState(t, cfg.ID, StateCrashed)
	for _, s := range env.m.List() {
		if s.ID == cfg.ID && !strings.Contains(s.Error, "KVM internal error") {
			t.Errorf("crash reason should come from the log: %q", s.Error)
		}
	}

	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatalf("restart after a crash: %v", err)
	}
	if err := env.m.PowerOff(cfg.ID); err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StateOff)
	if _, err := env.m.Power(cfg.ID, "explode", false); err == nil {
		t.Errorf("unknown actions must fail")
	}
}

// Right after the fork the kernel shows an empty command line until the new
// program is loaded, for milliseconds when it is not in the page cache: the
// first start after boot failed this way, and QEMU then found its run folder
// gone.
func TestStartWhileCommandLineBlank(t *testing.T) {
	env := newTestEnv(t)
	cfg, err := env.m.Create(CreateRequest{Name: "Cold", OSType: "other", MemoryMiB: 512}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	env.fake.blankReads = 1
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatalf("a start must not fail while QEMU's command line is not readable yet: %v", err)
	}
	if env.state(t, cfg.ID) != StateRunning {
		t.Fatalf("the VM should run")
	}
	if p := env.proc(t, cfg.ID); p.blank != 0 {
		t.Errorf("the empty command line was not seen (%d reads left), so this test proves nothing", p.blank)
	}
	if err := env.m.PowerOff(cfg.ID); err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StateOff)
}

func TestReadoptAfterRestart(t *testing.T) {
	env := newTestEnv(t)
	cfg, err := env.m.Create(CreateRequest{Name: "Debian", OSType: "debian"}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	pid := env.pid(cfg.ID)

	// ArozOS stops: the VM keeps running.
	env.m.Close(false, 0)
	if !env.fake.Alive(pid, ProcessMarker(cfg.ID)) {
		t.Fatalf("closing the manager stopped the VM")
	}

	m2, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	env.m = m2
	defer m2.Close(false, 0)
	if env.state(t, cfg.ID) != StateRunning || env.pid(cfg.ID) != pid {
		t.Fatalf("the running VM was not picked up again")
	}
	if err := m2.PowerOff(cfg.ID); err != nil {
		t.Fatal(err)
	}
	env.waitState(t, cfg.ID, StateOff)

	// A host shutdown powers VMs down before letting go.
	if err := m2.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	pid = env.pid(cfg.ID)
	m2.Close(true, 3*time.Second)
	if env.fake.Alive(pid, ProcessMarker(cfg.ID)) {
		t.Errorf("a host shutdown must power the VM off")
	}
}

func TestStartRefusals(t *testing.T) {
	env := newTestEnv(t)
	a, _ := env.m.Create(CreateRequest{Name: "A", OSType: "linux", MemoryMiB: 8192}, "admin")
	b, _ := env.m.Create(CreateRequest{Name: "B", OSType: "linux", MemoryMiB: 8192}, "admin")
	if err := env.m.Start(a.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(b.ID, false); err == nil || !strings.Contains(err.Error(), "not enough memory") {
		t.Errorf("memory check: %v", err)
	}
	if err := env.m.Start(b.ID, true); err != nil {
		t.Errorf("force skips the memory check: %v", err)
	}
	env.m.PowerOff(a.ID)
	env.m.PowerOff(b.ID)
	env.waitState(t, a.ID, StateOff)
	env.waitState(t, b.ID, StateOff)

	env.fake.failNext = "qemu-system-x86_64: could not load PC BIOS 'bios-256k.bin'"
	c, _ := env.m.Create(CreateRequest{Name: "C", OSType: "other", MemoryMiB: 512}, "admin")
	if err := env.m.Start(c.ID, false); err == nil || !strings.Contains(err.Error(), "bios-256k.bin") {
		t.Errorf("QEMU's own error should be reported: %v", err)
	}
	if env.state(t, c.ID) != StateOff {
		t.Errorf("a failed start leaves the VM off")
	}

	fwd := []PortForward{{Proto: "tcp", Bind: BindLocal, HostPort: 8080, GuestPort: 80}}
	d, err := env.m.Create(CreateRequest{Name: "D", OSType: "other", MemoryMiB: 512, Forwards: fwd}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(d.ID, false); err == nil || !strings.Contains(err.Error(), "ArozOS itself") {
		t.Errorf("forward onto ArozOS's port: %v", err)
	}

	// A disc that disappeared does not block the start.
	e, _ := env.m.Create(CreateRequest{Name: "E", OSType: "other", MemoryMiB: 512, ISO: "user:/w.iso"}, "admin")
	next, _ := env.m.Get(e.ID)
	next.Config.CDROMs[0].VPath = "user:/gone.iso"
	entry, _ := env.m.entry(e.ID)
	entry.cfg = next.Config
	if err := env.m.Start(e.ID, true); err != nil {
		t.Fatalf("a missing disc should not block the start: %v", err)
	}
	for _, s := range env.m.List() {
		if s.ID == e.ID && (len(s.Warnings) != 1 || !strings.Contains(s.Warnings[0], "gone.iso")) {
			t.Errorf("missing disc warning: %v", s.Warnings)
		}
	}

	env.fake.host.QemuPath = ""
	env.m.RefreshHost()
	if err := env.m.Start(c.ID, false); err == nil || !strings.Contains(err.Error(), "QEMU is not installed") {
		t.Errorf("an unready host refuses to start: %v", err)
	}
	if _, err := env.m.Create(CreateRequest{Name: "F", OSType: "linux"}, "admin"); err == nil {
		t.Errorf("an unready host refuses to create")
	}
}

func TestUpdateRules(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "VM", OSType: "ubuntu"}, "admin")

	next := cfg.Clone()
	next.MemoryMiB, next.CPU.Cores = 2048, 4
	next.ID, next.UUID = "ffffffff", "00000000-0000-4000-8000-000000000000" // ignored: identity stays
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil {
		t.Fatal(err)
	}
	d, _ := env.m.Get(cfg.ID)
	if d.Config.MemoryMiB != 2048 || d.Config.ID != cfg.ID || d.Config.UUID != cfg.UUID {
		t.Errorf("update result: %+v", d.Config)
	}
	saved, err := loadConfig(d.Folder)
	if err != nil || saved.MemoryMiB != 2048 {
		t.Errorf("update not saved: %+v, %v", saved, err)
	}

	add := d.Config.Clone()
	add.Disks = append(add.Disks, DiskConfig{File: "disk1.qcow2", Bus: BusVirtio})
	if err := env.m.Update(cfg.ID, add, "admin"); err == nil {
		t.Errorf("adding a disk here must fail")
	}
	cd := d.Config.Clone()
	cd.CDROMs[0].VPath = "user:/new.iso"
	if err := env.m.Update(cfg.ID, cd, "bob"); err != nil {
		t.Fatal(err)
	}
	d, _ = env.m.Get(cfg.ID)
	if d.Config.CDROMs[0].Owner != "bob" {
		t.Errorf("a changed disc belongs to who set it: %q", d.Config.CDROMs[0].Owner)
	}
	cd.CDROMs[0].VPath = "user:/gone.iso"
	if err := env.m.Update(cfg.ID, cd, "bob"); err == nil {
		t.Errorf("an unreadable disc must be refused")
	}

	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	live := d.Config.Clone()
	live.MemoryMiB = 4096
	if err := env.m.Update(cfg.ID, live, "admin"); err == nil || !strings.Contains(err.Error(), "power off") {
		t.Errorf("memory change while running: %v", err)
	}
	live = d.Config.Clone()
	live.Name, live.Autostart = "Renamed", true
	if err := env.m.Update(cfg.ID, live, "admin"); err != nil {
		t.Errorf("rename while running: %v", err)
	}
	if err := env.m.Delete(cfg.ID, false); err == nil {
		t.Errorf("deleting a running VM must fail")
	}
}

func TestDeleteAndLibraries(t *testing.T) {
	env := newTestEnv(t)
	os.MkdirAll(filepath.Join(env.base, "bigdisk", "VMs"), 0755)
	lib, err := env.m.AddLibrary("Big disk", "user:/bigdisk/VMs", "admin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.m.AddLibrary("Again", "user:/bigdisk/VMs", "admin"); err == nil {
		t.Errorf("the same folder twice must fail")
	}
	os.MkdirAll(filepath.Join(env.base, "bigdisk", "VMs", "inner"), 0755)
	if _, err := env.m.AddLibrary("Inner", "user:/bigdisk/VMs/inner", "admin"); err == nil {
		t.Errorf("a library inside another must fail")
	}

	keep, _ := env.m.Create(CreateRequest{Name: "Keep", OSType: "ubuntu", Library: lib.ID}, "admin")
	gone, _ := env.m.Create(CreateRequest{Name: "Gone", OSType: "ubuntu", Library: lib.ID}, "admin")
	if err := env.m.RemoveLibrary(lib.ID); err == nil {
		t.Errorf("a library with VMs cannot be removed")
	}
	if err := env.m.RemoveLibrary(defaultLibrary); err == nil {
		t.Errorf("the default library cannot be removed")
	}
	found := false
	for _, l := range env.m.Libraries() {
		if l.ID == lib.ID && l.VMs == 2 && l.Free > 0 {
			found = true
		}
	}
	if !found {
		t.Errorf("library listing: %+v", env.m.Libraries())
	}

	// A new manager finds the extra library and its VMs again.
	m2, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(m2.List()) != 2 {
		t.Errorf("reloaded manager lists %d VMs", len(m2.List()))
	}
	m2.Close(false, 0)

	keepDir := filepath.Join(lib.Path, "vm-"+keep.ID)
	if err := env.m.Delete(keep.ID, true); err != nil {
		t.Fatal(err)
	}
	if !fileExists(filepath.Join(keepDir, "disk0.qcow2")) || fileExists(filepath.Join(keepDir, configFile)) {
		t.Errorf("keepDisks leaves only the disks")
	}
	if err := env.m.Delete(gone.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(lib.Path, "vm-"+gone.ID)); !os.IsNotExist(err) {
		t.Errorf("the VM folder should be gone")
	}
	if err := env.m.RemoveLibrary(lib.ID); err != nil {
		t.Errorf("an empty library can be removed: %v", err)
	}
}

func TestHandlers(t *testing.T) {
	env := newTestEnv(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/create", env.m.HandleCreate)
	mux.HandleFunc("/list", env.m.HandleList)
	mux.HandleFunc("/power", env.m.HandlePower)
	mux.HandleFunc("/shot", env.m.HandleScreenshot)
	mux.HandleFunc("/host", env.m.HandleHostInfo)
	mux.HandleFunc("/vnc", env.m.HandleConsole)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	post := func(path string, form url.Values) map[string]interface{} {
		t.Helper()
		resp, err := http.PostForm(srv.URL+path, form)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var v interface{}
		json.NewDecoder(resp.Body).Decode(&v)
		if m, ok := v.(map[string]interface{}); ok {
			return m
		}
		return map[string]interface{}{"value": v}
	}

	cfgJSON := `{"name":"Web","osType":"ubuntu","diskGiB":5}`
	if r := post("/create", url.Values{"config": {cfgJSON}}); r["error"] == nil {
		t.Errorf("create without a CSRF token must fail: %v", r)
	}
	if r := post("/create", url.Values{"config": {`{"name":"x","osTyp":"ubuntu"}`}, "csrft": {"ok"}}); r["error"] == nil || !strings.Contains(r["error"].(string), "unknown field") {
		t.Errorf("unknown fields are reported: %v", r)
	}
	r := post("/create", url.Values{"config": {cfgJSON}, "csrft": {"ok"}, "start": {"true"}})
	cfg, ok := r["config"].(map[string]interface{})
	if !ok || r["startError"] != nil {
		t.Fatalf("create and start: %v", r)
	}
	id := cfg["id"].(string)

	if resp, _ := http.Get(srv.URL + "/create"); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET on a changing endpoint: %d", resp.StatusCode)
	}

	resp, err := http.Get(srv.URL + "/list")
	if err != nil {
		t.Fatal(err)
	}
	var list []VMStatus
	json.NewDecoder(resp.Body).Decode(&list)
	resp.Body.Close()
	if len(list) != 1 || list[0].State != StateRunning {
		t.Errorf("list: %+v", list)
	}

	resp, _ = http.Get(srv.URL + "/shot?id=" + id + "&w=40")
	if resp.Header.Get("Content-Type") != "image/png" {
		t.Errorf("screenshot content type %q", resp.Header.Get("Content-Type"))
	}
	resp.Body.Close()

	// The console bridges a WebSocket to the VM's VNC socket.
	vnc, err := env.m.VNCSocket(id)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", vnc)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				c.Write([]byte("RFB 003.008\n"))
				buf := make([]byte, 64)
				n, _ := c.Read(buf)
				c.Write(bytes.ToUpper(buf[:n]))
			}(c)
		}
	}()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/vnc?id=" + id
	if _, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {"http://evil.example"}}); err == nil {
		t.Errorf("a foreign origin must not open the console")
	}
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Sec-WebSocket-Protocol": {"binary"}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	ws.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, greet, err := ws.ReadMessage(); err != nil || string(greet) != "RFB 003.008\n" {
		t.Fatalf("VNC greeting through the bridge: %q, %v", greet, err)
	}
	ws.WriteMessage(websocket.BinaryMessage, []byte("rfb 003.008\n"))
	if _, echo, err := ws.ReadMessage(); err != nil || string(echo) != "RFB 003.008\n" {
		t.Errorf("client bytes through the bridge: %q, %v", echo, err)
	}

	if r := post("/power", url.Values{"id": {id}, "action": {"poweroff"}, "csrft": {"ok"}}); r["ok"] != true {
		t.Errorf("power off: %v", r)
	}
	env.waitState(t, id, StateOff)

	resp, _ = http.Get(srv.URL + "/host")
	var h HostInfo
	json.NewDecoder(resp.Body).Decode(&h)
	resp.Body.Close()
	if !h.Ready || h.InstallCommand == "" {
		t.Errorf("host info: %+v", h)
	}
}

func TestTPMStaysRootWhenFolderUnreachable(t *testing.T) {
	env := newTestEnv(t)
	env.fake.host.Root, env.fake.host.RunAs = true, VMUser
	env.fake.reachable = false
	env.m.RefreshHost()
	cfg, err := env.m.Create(CreateRequest{Name: "W", OSType: "windows11", DiskGiB: -1}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(cfg.ID, true); err != nil {
		t.Fatal(err)
	}
	if env.fake.tpms[0].RunAs != "" {
		t.Errorf("swtpm must not drop to an account that cannot reach its state: %+v", env.fake.tpms[0])
	}
	if !hasPair(env.fake.launches[0].Args, "-runas", VMUser) {
		t.Errorf("QEMU still drops privileges: it opens its files first")
	}
}

func TestReadoptFindsOtherRunFolder(t *testing.T) {
	env := newTestEnv(t)
	cfg, _ := env.m.Create(CreateRequest{Name: "Moved", OSType: "debian"}, "admin")
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	pid := env.pid(cfg.ID)
	env.m.Close(false, 0)

	// ArozOS comes back as root: new VMs would use the runtime folder, the old one is still found.
	env.fake.runtimeBase = filepath.Join(env.base, "rt")
	m2, err := NewManager(env.opts)
	if err != nil {
		t.Fatal(err)
	}
	env.m = m2
	defer m2.Close(false, 0)
	if env.state(t, cfg.ID) != StateRunning || env.pid(cfg.ID) != pid {
		t.Fatalf("the VM in the old run folder was not found")
	}
	if _, err := m2.Screenshot(cfg.ID, 50); err != nil {
		t.Errorf("screenshot through the old run folder: %v", err)
	}
	sock, _ := m2.VNCSocket(cfg.ID)
	if !strings.HasPrefix(sock, filepath.Join(env.base, "run", cfg.ID)) {
		t.Errorf("VNC socket should stay in the old folder: %s", sock)
	}
	m2.PowerOff(cfg.ID)
	env.waitState(t, cfg.ID, StateOff)
}
