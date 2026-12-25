//go:build windows

package procinfo

import (
	"os"
	"path/filepath"
	"testing"
	"unsafe"
)

func TestWindowsDetails(t *testing.T) {
	want := uintptr(80)
	if unsafe.Sizeof(uintptr(0)) == 4 {
		want = 64
	}
	if got := unsafe.Sizeof(systemThread{}); got != want {
		t.Errorf("a thread takes %d bytes, want %d", got, want)
	}
	list, err := NewSampler().Sample(0)
	if err != nil {
		t.Fatal(err)
	}
	self, system := false, false
	for _, p := range list {
		switch p.PID {
		case int32(os.Getpid()):
			self = p.Private > 0 && p.Private <= p.RSS && p.Handles > 0 && p.Threads > 0 && !p.Suspended && p.User != "" && p.Command != ""
			if !self {
				t.Errorf("own process = %+v", p)
			}
		case 4:
			system = p.Name == "System" && p.Threads > 0
		case 0:
			if p.CPU != 0 {
				t.Errorf("the idle process uses %v %%", p.CPU)
			}
		}
	}
	if !self || !system {
		t.Errorf("own process %v, System %v", self, system)
	}
}

func TestFileDescription(t *testing.T) {
	explorer := filepath.Join(os.Getenv("SystemRoot"), "explorer.exe")
	if _, err := os.Stat(explorer); err != nil {
		t.Skip("no Explorer here")
	}
	if got := fileDescription(explorer); got == "" {
		t.Error("Explorer has no description")
	}
	if got := fileDescription(filepath.Join(t.TempDir(), "nothing.exe")); got != "" {
		t.Errorf("a missing file is %q", got)
	}
}

func BenchmarkSample(b *testing.B) {
	s := NewSampler()
	s.Sample(0)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s.Sample(0)
	}
}
