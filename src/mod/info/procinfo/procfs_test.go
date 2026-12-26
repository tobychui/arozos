package procinfo

import (
	"strings"
	"testing"

	"imuslab.com/arozos/mod/info/sysfs"
)

const statTail = " 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 7 0 12345 1000000 300 18446744073709551615 1 1 0 0 0 0 0"

func TestParseStat(t *testing.T) {
	cases := []struct {
		name, line string
		ok         bool
		want       procStat
	}{
		{"plain", "4242 (nginx) S" + statTail, true,
			procStat{name: "nginx", state: "S", ppid: 1, ticks: 300, threads: 7, started: 12345, vsize: 1000000, rssPages: 300}},
		{"brackets and spaces in the name", "4242 (a) R (b) T" + statTail, true,
			procStat{name: "a) R (b", state: "T", ppid: 1, ticks: 300, threads: 7, started: 12345, vsize: 1000000, rssPages: 300}},
		{"state the table does not know", "4242 (x) W" + statTail, true,
			procStat{name: "x", ppid: 1, ticks: 300, threads: 7, started: 12345, vsize: 1000000, rssPages: 300}},
		{"cut short", "4242 (x) S 1 2 3", false, procStat{}},
		{"no name", "4242 S 1", false, procStat{}},
		{"brackets the wrong way round", "4242 )x( S" + statTail, false, procStat{}},
		{"empty", "", false, procStat{}},
	}
	for _, c := range cases {
		got, ok := parseStat(c.line)
		if ok != c.ok || got != c.want {
			t.Errorf("%s: %+v, %v", c.name, got, ok)
		}
	}
}

func TestReadProcTree(t *testing.T) {
	tree := sysfs.Map{
		"proc/stat":         "cpu  1 2 3\nbtime 1700000000\nprocesses 5\n",
		"proc/uptime":       "1 1",
		"proc/42/stat":      "42 (chromium-browse) S" + statTail,
		"proc/42/statm":     "500 300 100 1 0 1 0",
		"proc/42/cmdline":   "/chromium/chromium-browser\x00--type=gpu\x00",
		"proc/42/status":    "Name:\tchromium\nUid:\t1000\t1000\t1000\t1000\n",
		"proc/7/stat":       "7 (kworker/0:1) I" + statTail,
		"proc/7/cmdline":    "",
		"proc/7/status":     "Uid:\t0\t0\t0\t0\n",
		"proc/99/status":    "ended while it was read",
		"proc/self/stat":    "42 (x) S" + statTail,
		"proc/sys/kernel/x": "1",
	}
	r := newProcReader(tree)
	r.pageSize = 4096
	r.userName = func(uid string) string { return map[string]string{"0": "root", "1000": "alice"}[uid] }
	recs, err := r.read(func(k procKey) bool { return true })
	if err != nil || len(recs) != 2 {
		t.Fatalf("%+v, %v", recs, err)
	}
	by := map[int32]procRecord{}
	for _, rec := range recs {
		by[rec.key.pid] = rec
	}
	a := by[42]
	if a.static == nil || a.static.name != "chromium-browser" || a.static.user != "alice" || a.static.command != "/chromium/chromium-browser --type=gpu" {
		t.Errorf("static = %+v", a.static)
	}
	if a.key.created != 1700000000*1000+123450 || a.cpuTime != 3 || a.rss != 300*4096 || a.private != 200*4096 || a.threads != 7 || a.state != "S" {
		t.Errorf("record = %+v", a)
	}
	if k := by[7]; k.static.name != "kworker/0:1" || k.static.user != "root" || k.static.command != "" || k.state != "I" {
		t.Errorf("kernel thread = %+v %+v", k, k.static)
	}
	recs, _ = r.read(func(k procKey) bool { return false })
	if recs[0].static != nil {
		t.Error("static parts were read again")
	}
	if _, err := newProcReader(sysfs.Map{}).read(func(procKey) bool { return true }); err == nil {
		t.Error("an empty tree gave processes")
	}
}

func TestFullName(t *testing.T) {
	cases := []struct{ name, program, want string }{
		{"bash", "/shells/bash", "bash"},
		{"systemd-journal", "/lib/systemd/systemd-journald", "systemd-journald"},
		{"systemd-journal", "", "systemd-journal"},
		{"NetworkManager-", "/tools/python3", "NetworkManager-"},
	}
	for _, c := range cases {
		if got := fullName(c.name, c.program); got != c.want {
			t.Errorf("fullName(%q, %q) = %q, want %q", c.name, c.program, got, c.want)
		}
	}
}

func TestPrivateMemory(t *testing.T) {
	cases := map[string]uint64{"500 300 100 1": 200 * 4096, "500 300 400 1": 0, "": 0, "x y z": 0}
	for in, want := range cases {
		if got := privateMemory(in, 4096); got != want {
			t.Errorf("privateMemory(%q) = %d, want %d", in, got, want)
		}
	}
}

func TestShorten(t *testing.T) {
	if got := shorten(strings.Repeat("a", maxCommand+10)); len(got) != maxCommand {
		t.Errorf("%d bytes", len(got))
	}
	if got := shorten("short"); got != "short" {
		t.Errorf("shorten = %q", got)
	}
}
