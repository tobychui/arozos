//go:build (linux && !mipsle) || darwin || freebsd

package syncthingserv

/*
	Starting without $HOME

	Syncthing looks up the home folder while the program starts and panics
	when there is none. scripts/vendor-syncthing.sh patches a fallback into
	the vendored copy; these tests fail when that patch gets lost.
*/

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	stfs "github.com/syncthing/syncthing/lib/fs"
)

func TestHomeFolderIsFoundWithoutHomeVariable(t *testing.T) {
	home := t.TempDir()
	tests := []struct {
		name string
		env  string
		path string
		want string //empty: any absolute path
	}{
		{"variable set", home, "~", home},
		{"variable set, below home", home, "~/Sync", filepath.Join(home, "Sync")},
		{"variable empty", "", "~", ""},
		{"variable empty, below home", "", "~/Sync", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("HOME", tt.env)
			got, err := stfs.ExpandTilde(tt.path)
			if err != nil {
				t.Fatalf("ExpandTilde(%q): %v", tt.path, err)
			}
			if !filepath.IsAbs(got) {
				t.Errorf("ExpandTilde(%q) = %q, want an absolute path", tt.path, got)
			}
			if tt.want != "" && got != tt.want {
				t.Errorf("ExpandTilde(%q) = %q, want %q", tt.path, got, tt.want)
			}
		})
	}
}

// The panic came from a package init, before main and before any test, so
// only a new process shows it.
func TestProgramStartsWithoutHomeVariable(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^$")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("start without $HOME: %v\n%s", err, out)
	}
}
