//go:build linux

package qemu

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestReachable(t *testing.T) {
	p := linuxPlatform{}
	me, myGroup := os.Getuid(), os.Getgid()
	if me == 0 {
		t.Skip("permission bits do not stop root")
	}
	root := t.TempDir()
	// The test's own temp folders are private (0700); open them for searching
	// so only "home" decides.
	for d := root; d != filepath.Clean(os.TempDir()) && d != filepath.Dir(d); d = filepath.Dir(d) {
		if st, err := os.Stat(d); err == nil && st.Mode().Perm()&0001 == 0 {
			os.Chmod(d, st.Mode().Perm()|0011)
		}
	}
	home := filepath.Join(root, "home")
	tpm := filepath.Join(home, "arozos", "vm-1", "tpm")
	if err := os.MkdirAll(tpm, 0755); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(home, 0755)

	tests := []struct {
		name     string
		mode     os.FileMode
		uid, gid int
		want     bool
	}{
		{"owner of a private home", 0700, me, myGroup, true},
		{"stranger and a private home", 0700, 54321, 54321, false},
		{"stranger and a searchable home", 0711, 54321, 54321, true},
		{"group member and a group searchable home", 0710, 54321, myGroup, true},
		{"group member and a private home", 0700, 54321, myGroup, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := os.Chmod(home, tt.mode); err != nil {
				t.Fatal(err)
			}
			if got := p.Reachable(tpm, tt.uid, tt.gid); got != tt.want {
				t.Errorf("Reachable = %v, want %v", got, tt.want)
			}
		})
	}
	if p.Reachable(filepath.Join(home, "missing", "x"), me, myGroup) {
		t.Errorf("a path under a missing folder is not reachable")
	}
}

func TestRuntimeBaseNeedsRoot(t *testing.T) {
	got := linuxPlatform{}.RuntimeBase()
	if os.Geteuid() != 0 && got != "" {
		t.Errorf("a normal user keeps sockets in the ArozOS folder, got %q", got)
	}
	if os.Geteuid() == 0 && got == "" {
		t.Errorf("root should use the runtime folder")
	}
}

func TestAlive(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh command")
	}
	p := linuxPlatform{}
	// The marker is sh's $0; the trailing ":" keeps sh from replacing itself
	// with sleep, which would drop it from the command line.
	pid, err := start(sh, []string{"-c", "sleep 30; :", "process=arozos-vm-alivetest"}, filepath.Join(t.TempDir(), "log"))
	if err != nil {
		t.Fatal(err)
	}
	// start makes a new session: this also ends the sleep.
	defer syscall.Kill(-pid, syscall.SIGKILL)
	// start returns before the kernel has necessarily put the new command
	// line in place; only the empty marker may be asked at once.
	if !p.Alive(pid, "") {
		t.Fatalf("a process that was just started must count as running")
	}
	eventually(t, 5*time.Second, "the command line", func() bool { return p.Alive(pid, "process=arozos-vm-alivetest") })

	tests := []struct {
		name   string
		pid    int
		marker string
		want   bool
	}{
		{"running, any command line", pid, "", true},
		{"running, its marker", pid, "process=arozos-vm-alivetest", true},
		{"running, another marker", pid, "process=arozos-vm-other", false},
		{"no pid", 0, "", false},
		{"pid that does not exist", 1 << 30, "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := p.Alive(tt.pid, tt.marker); got != tt.want {
				t.Errorf("Alive(%d, %q) = %v, want %v", tt.pid, tt.marker, got, tt.want)
			}
		})
	}

	if err := p.Signal(pid, true); err != nil {
		t.Fatal(err)
	}
	eventually(t, 5*time.Second, "the killed process to be gone", func() bool { return !p.Alive(pid, "") })
}
