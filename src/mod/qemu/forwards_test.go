package qemu

import (
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := l.Addr().(*net.TCPAddr).Port
	l.Close()
	return p
}

func TestDiffForwards(t *testing.T) {
	ssh := PortForward{Name: "SSH", Proto: "tcp", Bind: BindAll, HostPort: 2222, GuestPort: 22}
	web := PortForward{Proto: "tcp", Bind: BindLocal, HostPort: 8000, GuestPort: 80}
	renamed := ssh
	renamed.Name = "Shell"
	moved := ssh
	moved.HostPort = 2223
	tests := []struct {
		name         string
		old, next    []PortForward
		same         bool
		remove, adds int
	}{
		{"nothing", nil, []PortForward{}, true, 0, 0},
		{"rename only", []PortForward{ssh}, []PortForward{renamed}, true, 0, 0},
		{"add one", []PortForward{ssh}, []PortForward{ssh, web}, false, 0, 1},
		{"remove one", []PortForward{ssh, web}, []PortForward{web}, false, 1, 0},
		{"move a port", []PortForward{ssh}, []PortForward{moved}, false, 1, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := sameForwards(tt.old, tt.next); got != tt.same {
				t.Errorf("sameForwards = %v", got)
			}
			r, a := diffForwards(tt.old, tt.next)
			if len(r) != tt.remove || len(a) != tt.adds {
				t.Errorf("diff removes %d adds %d, want %d/%d", len(r), len(a), tt.remove, tt.adds)
			}
		})
	}
	if hostfwdRule(ssh) != "tcp:0.0.0.0:2222-:22" || hostfwdSource(ssh) != "tcp:0.0.0.0:2222" {
		t.Errorf("rule syntax: %s / %s", hostfwdRule(ssh), hostfwdSource(ssh))
	}
}

// recorded returns copies of what the fake QEMU of a VM received, under its lock.
func (env *testEnv) recorded(t *testing.T, id string) (calls, hmp []string) {
	t.Helper()
	env.fake.mu.Lock()
	defer env.fake.mu.Unlock()
	p := env.fake.procs[env.pid(id)]
	return append([]string(nil), p.calls...), append([]string(nil), p.hmp...)
}

func (env *testEnv) proc(t *testing.T, id string) *fakeProc {
	t.Helper()
	env.fake.mu.Lock()
	defer env.fake.mu.Unlock()
	return env.fake.procs[env.pid(id)]
}

func TestLiveForwards(t *testing.T) {
	env := newTestEnv(t)
	first := freePort(t)
	cfg, err := env.m.Create(CreateRequest{Name: "Web", OSType: "debian", DiskGiB: 1,
		Forwards: []PortForward{{Name: "SSH", Proto: "tcp", Bind: BindLocal, HostPort: first, GuestPort: 22}}}, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	get := func() *VMConfig { d, _ := env.m.Get(cfg.ID); return d.Config }

	// Add a forward while it runs.
	second := freePort(t)
	next := get()
	next.Network.Forwards = append(next.Network.Forwards, PortForward{Name: "Web", Proto: "tcp", Bind: BindLocal, HostPort: second, GuestPort: 80})
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil {
		t.Fatalf("live add: %v", err)
	}
	p := env.proc(t, cfg.ID)
	hmp := func() []string { _, h := env.recorded(t, cfg.ID); return h }
	want := "hostfwd_add net0 tcp:127.0.0.1:" + itoa(second) + "-:80"
	if h := hmp(); len(h) != 1 || h[0] != want {
		t.Fatalf("monitor commands %q, want %q", h, want)
	}
	if len(get().Network.Forwards) != 2 {
		t.Errorf("the new forward was not saved")
	}

	// Rename only: nothing reaches QEMU.
	next = get()
	next.Network.Forwards[0].Name = "Shell"
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil || len(hmp()) != 1 {
		t.Errorf("a rename must not touch QEMU: %v %q", err, hmp())
	}

	// Move the first forward to another port: remove, then add.
	third := freePort(t)
	next = get()
	next.Network.Forwards[0].HostPort = third
	if err := env.m.Update(cfg.ID, next, "admin"); err != nil {
		t.Fatalf("live move: %v", err)
	}
	if got := hmp()[1:]; len(got) != 2 || !strings.HasPrefix(got[0], "hostfwd_remove net0 tcp:127.0.0.1:"+itoa(first)) ||
		!strings.HasPrefix(got[1], "hostfwd_add net0 tcp:127.0.0.1:"+itoa(third)) {
		t.Errorf("move commands %q", got)
	}

	// QEMU refuses an add: the removal before it is undone and nothing is saved.
	before := get()
	next = get()
	next.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindLocal, HostPort: freePort(t), GuestPort: 9999}}
	n := len(hmp())
	if err := env.m.Update(cfg.ID, next, "admin"); err == nil || !strings.Contains(err.Error(), "could not forward") {
		t.Fatalf("a refused add must fail: %v", err)
	}
	if !sameForwards(get().Network.Forwards, before.Network.Forwards) {
		t.Errorf("a failed live change must not be saved")
	}
	env.fake.mu.Lock()
	if len(p.rules) != 2 {
		t.Errorf("rollback left %d rules, want the 2 from before: %v (commands %q)", len(p.rules), p.rules, p.hmp[n:])
	}
	env.fake.mu.Unlock()

	// A port something else listens on is refused before QEMU is asked.
	busy, _ := net.Listen("tcp", "127.0.0.1:0")
	defer busy.Close()
	next = get()
	next.Network.Forwards = append(next.Network.Forwards, PortForward{Proto: "tcp", Bind: BindLocal, HostPort: busy.Addr().(*net.TCPAddr).Port, GuestPort: 443})
	if err := env.m.Update(cfg.ID, next, "admin"); err == nil || !strings.Contains(err.Error(), "in use") {
		t.Errorf("busy port: %v", err)
	}

	// Hardware still needs the VM off, also together with a forward change.
	next = get()
	next.MemoryMiB = 1024
	next.Network.Forwards = nil
	if err := env.m.Update(cfg.ID, next, "admin"); err == nil || !strings.Contains(err.Error(), "power off") {
		t.Errorf("memory with forwards: %v", err)
	}
}

func TestLiveForwardsPrivilegedPortAsRoot(t *testing.T) {
	env := newTestEnv(t)
	env.fake.host.Root, env.fake.host.RunAs, env.fake.reachable = true, VMUser, true
	env.fake.runtimeBase = filepath.Join(env.base, "rt")
	env.m.RefreshHost()
	cfg, _ := env.m.Create(CreateRequest{Name: "Web", OSType: "debian", DiskGiB: 1}, "admin")
	if err := env.m.Start(cfg.ID, false); err != nil {
		t.Fatal(err)
	}
	d, _ := env.m.Get(cfg.ID)
	next := d.Config
	next.Network.Forwards = []PortForward{{Proto: "tcp", Bind: BindAll, HostPort: 80, GuestPort: 80}}
	if err := env.m.Update(cfg.ID, next, "admin"); err == nil || !strings.Contains(err.Error(), "below 1024") {
		t.Errorf("port 80 after the privilege drop: %v", err)
	}
	if st, err := os.Stat(filepath.Join(env.base, "rt")); err != nil || st.Mode().Perm() != 0711 {
		t.Errorf("the runtime folder must be 0711 so the VM account can reach its own folder: %v %v", st.Mode().Perm(), err)
	}
}

func itoa(n int) string { return strconv.Itoa(n) }
