package agi

import (
	"encoding/json"
	"math"
	"os"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"github.com/shirou/gopsutil/v4/cpu"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/info/procinfo"
	"imuslab.com/arozos/mod/permission"
	user "imuslab.com/arozos/mod/user"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-6 }

func TestCPULoadBetween(t *testing.T) {
	a := cpu.TimesStat{User: 10, System: 5, Idle: 100, Iowait: 1, Nice: 1}
	b := cpu.TimesStat{User: 13, System: 6, Idle: 104, Iowait: 2, Nice: 1, Irq: 1}
	got := cpuLoadBetween(a, b)
	want := CPULoad{User: 30, System: 10, Idle: 40, IOWait: 10, Other: 10}
	if !near(got.User, want.User) || !near(got.System, want.System) || !near(got.Idle, want.Idle) ||
		!near(got.IOWait, want.IOWait) || !near(got.Other, want.Other) {
		t.Errorf("got %+v, want %+v", *got, want)
	}
	if got := cpuLoadBetween(b, b); got.Idle != 100 {
		t.Errorf("no time passed: %+v", *got)
	}
	if got := cpuLoadBetween(b, a); got.Idle != 100 || got.User != 0 {
		t.Errorf("counters went back: %+v", *got)
	}
}

func TestCPUSampler(t *testing.T) {
	clock := time.UnixMilli(5_000)
	readings := []cpu.TimesStat{{User: 0, Idle: 0}, {User: 1, Idle: 3}, {User: 3, Idle: 3}}
	n := 0
	s := &cpuSampler{
		now:   func() time.Time { return clock },
		sleep: func(d time.Duration) { clock = clock.Add(d) },
		read:  func() (cpu.TimesStat, error) { r := readings[n]; n++; return r, nil },
	}
	if got := s.sample(); got == nil || !near(got.User, 25) {
		t.Fatalf("first sample = %+v", got)
	}
	clock = clock.Add(time.Second)
	if got := s.sample(); got == nil || !near(got.User, 100) || n != 3 {
		t.Fatalf("second sample = %+v after %d reads", got, n)
	}
}

func newSysinfoVM(t *testing.T, admin bool) *otto.Otto {
	t.Helper()
	u := &user.User{Username: "alice"}
	if admin {
		u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
	}
	vm := otto.New()
	minimalGateway().injectSysinfoLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm
}

func TestSysinfoProcessesNeedAdmin(t *testing.T) {
	vm := newSysinfoVM(t, false)
	if got := runCatching(t, vm, `sysinfo.getProcesses()`); got != "PermissionDenied: Permission Denied: getProcesses requires admin permission" {
		t.Errorf("non-admin getProcesses: %q", got)
	}
	// the load is no secret
	val, err := vm.Run(`JSON.stringify(sysinfo.getSystemLoad())`)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := val.ToString()
	var load SystemLoad
	if err := json.Unmarshal([]byte(s), &load); err != nil {
		t.Fatalf("%s: %v", s, err)
	}
	if load.Cores < 1 || load.Uptime == 0 {
		t.Errorf("load = %s", s)
	}
}

func TestSysinfoProcessesForAdmin(t *testing.T) {
	vm := newSysinfoVM(t, true)
	val, err := vm.Run(`(function () {
		var list = sysinfo.getProcesses(), self = null;
		for (var i = 0; i < list.length; i++) if (list[i].pid === ` + jsonText(os.Getpid()) + `) self = list[i];
		return JSON.stringify(self);
	})()`)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := val.ToString()
	var p procinfo.Process
	if err := json.Unmarshal([]byte(s), &p); err != nil || p.PID == 0 {
		t.Fatalf("own process not listed: %s %v", s, err)
	}
	if p.Name == "" || p.RSS == 0 || p.Memory <= 0 {
		t.Errorf("own process = %+v", p)
	}
}
