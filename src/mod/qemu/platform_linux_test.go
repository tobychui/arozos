//go:build linux

package qemu

import (
	"os"
	"path/filepath"
	"testing"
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
