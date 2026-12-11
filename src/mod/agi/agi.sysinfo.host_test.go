package agi

import (
	"encoding/json"
	"runtime"
	"testing"
)

func TestHostInfo(t *testing.T) {
	h := hostInfo()
	t.Logf("%+v", h)
	if h.OS != runtime.GOOS || h.Arch != runtime.GOARCH {
		t.Errorf("os/arch = %s/%s", h.OS, h.Arch)
	}
	if h.Threads < 1 {
		t.Errorf("threads = %d", h.Threads)
	}
	if again := hostInfo(); again != h {
		t.Errorf("second read differs: %+v / %+v", again, h)
	}
}

func TestTidyCPUModel(t *testing.T) {
	cases := []struct{ in, want string }{
		{"Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz", "Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz"},
		{"  AMD Ryzen 7 5800X 8-Core Processor           ", "AMD Ryzen 7 5800X 8-Core Processor"},
		{"", ""},
	}
	for _, tc := range cases {
		if got := tidyCPUModel(tc.in); got != tc.want {
			t.Errorf("tidyCPUModel(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestTitleFirst(t *testing.T) {
	cases := []struct{ in, want string }{{"debian", "Debian"}, {"Ubuntu", "Ubuntu"}, {"", ""}}
	for _, tc := range cases {
		if got := titleFirst(tc.in); got != tc.want {
			t.Errorf("titleFirst(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSysinfoHostInfoForEveryone(t *testing.T) {
	vm := newSysinfoVM(t, false)
	val, err := vm.Run(`JSON.stringify(sysinfo.getHostInfo())`)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := val.ToString()
	var h HostInfo
	if err := json.Unmarshal([]byte(s), &h); err != nil {
		t.Fatalf("%s: %v", s, err)
	}
	if h != hostInfo() {
		t.Errorf("script got %+v, want %+v", h, hostInfo())
	}
}
