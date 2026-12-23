package agi

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/permission"
	user "imuslab.com/arozos/mod/user"
)

func registryGateway() *Gateway {
	g := minimalGateway()
	g.vmReg = newVMRegistry()
	return g
}

// startScript runs a script the way the Execute functions do and reports why
// it ended: the reason it was stopped for, or nil when it ran to its end
func startScript(t *testing.T, g *Gateway, execID, username, src string, prepare func(*otto.Otto)) chan error {
	t.Helper()
	ended, started := make(chan error, 1), make(chan struct{})
	go func() {
		vm := otto.New()
		vm.Set("delay", func(call otto.FunctionCall) otto.Value {
			ms, _ := call.Argument(0).ToInteger()
			g.scriptSleep(vm, time.Duration(ms)*time.Millisecond)
			return otto.TrueValue()
		})
		if prepare != nil {
			prepare(vm)
		}
		rec, leave := g.enterVM(vm, execID, "web/Test/"+execID+".agi", username, RuntimeKindApp)
		defer func() {
			leave()
			recover()
			ended <- rec.reason()
		}()
		close(started)
		vm.Run(src)
	}()
	<-started
	return ended
}

func waitEnd(t *testing.T, ended chan error) error {
	t.Helper()
	select {
	case err := <-ended:
		return err
	case <-time.After(5 * time.Second):
		t.Fatal("the script is still running")
		return nil
	}
}

// Whatever a stuck script is doing, stopping it ends it
func TestForceStopEndsStuckScripts(t *testing.T) {
	cases := []struct{ name, src string }{
		{"empty loop", `while (true) {}`},
		{"for loop", `for (;;);`},
		{"busy loop", `var i = 0; while (true) { i++; }`},
		{"recursion through functions", `function f(n) { return n === 0 ? 0 : f(n - 1); } while (true) f(20);`},
		{"loop in try", `try { while (true) { var a = 1; } } catch (e) {}`},
		{"loop around try", `while (true) { try { while (true) { var a = 1; } } catch (e) {} }`},
		{"nested try", `while (true) { try { try { while (true) { var a = 1; } } catch (e) {} } catch (e) {} }`},
		{"catch that starts over", `function f() { try { while (true) { var a = 1; } } catch (e) { f(); } } f();`},
		{"finally that starts over", `function f() { try { while (true) { var a = 1; } } finally { f(); } } f();`},
		{"callback loop", `var l = [1, 2, 3]; while (true) l.forEach(function (x) { try { x.y.z; } catch (e) {} });`},
		{"long delay", `delay(3600000);`},
		{"delay in a loop with try", `while (true) { try { delay(3600000); } catch (e) {} }`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			g := registryGateway()
			ended := startScript(t, g, "x", "alice", c.src, nil)
			time.Sleep(30 * time.Millisecond)
			if err := g.StopRuntime("x", "alice", false); err != nil {
				t.Fatal(err)
			}
			if reason := waitEnd(t, ended); reason != errForceStop {
				t.Errorf("reason = %v", reason)
			}
			if left := g.ListRuntimes("alice", true); len(left) != 0 {
				t.Errorf("still listed: %+v", left)
			}
		})
	}
}

// A request to a server that never answers ends with the script
func TestForceStopEndsHTTPRequests(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/body" { //answers, then never finishes the body
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	admin := &user.User{Username: "alice", PermissionGroup: []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}}
	for name, src := range map[string]string{
		"get":              `http.get("` + srv.URL + `/head");`,
		"get, stuck body":  `http.get("` + srv.URL + `/body");`,
		"request":          `http.request({url: "` + srv.URL + `/head"});`,
		"request, in loop": `while (true) { try { http.request({url: "` + srv.URL + `/body"}); } catch (e) {} }`,
	} {
		t.Run(name, func(t *testing.T) {
			g := registryGateway()
			ended := startScript(t, g, "x", "alice", src, func(vm *otto.Otto) {
				g.injectHTTPFunctions(&static.AgiLibInjectionPayload{VM: vm, User: admin})
			})
			time.Sleep(100 * time.Millisecond)
			select {
			case err := <-ended:
				t.Fatalf("ended before it was stopped: %v", err)
			default:
			}
			if err := g.StopRuntime("x", "alice", false); err != nil {
				t.Fatal(err)
			}
			if reason := waitEnd(t, ended); reason != errForceStop {
				t.Errorf("reason = %v", reason)
			}
		})
	}
}

func TestRuntimeAccess(t *testing.T) {
	g := registryGateway()
	a := startScript(t, g, "a", "alice", `delay(60000)`, nil)
	b := startScript(t, g, "b", "bob", `delay(60000)`, nil)

	names := func(list []VMInfo) string {
		s := ""
		for _, v := range list {
			s += v.ExecID
		}
		return s
	}
	if got := names(g.ListRuntimes("alice", false)); got != "a" {
		t.Errorf("alice sees %q", got)
	}
	if got := names(g.ListRuntimes("carol", false)); got != "" {
		t.Errorf("carol sees %q", got)
	}
	all := g.ListRuntimes("admin", true)
	if names(all) != "ab" || all[0].ID != 1 || all[1].ID != 2 || all[0].Kind != RuntimeKindApp {
		t.Errorf("admin sees %+v", all)
	}
	if err := g.StopRuntime("b", "alice", false); err == nil {
		t.Error("alice stopped the script of bob")
	}
	if err := g.StopRuntime("nothing", "admin", true); err == nil {
		t.Error("stopping an unknown script succeeded")
	}
	if rec, _ := g.vmReg.get("b"); rec.reason() != nil {
		t.Error("a refused stop marked the script")
	}
	if err := g.StopRuntime("b", "admin", true); err != nil {
		t.Error(err)
	}
	if err := g.StopRuntime("a", "alice", false); err != nil {
		t.Error(err)
	}
	waitEnd(t, a)
	waitEnd(t, b)
}

// A script waiting in a native call that cannot be cancelled is shown as
// stopping, and ends once the call returns
func TestStoppingIsShown(t *testing.T) {
	g := registryGateway()
	entered, release := make(chan struct{}), make(chan struct{})
	ended := startScript(t, g, "x", "alice", `try { nativeCall(); } catch (e) {} while (true) {}`, func(vm *otto.Otto) {
		vm.Set("nativeCall", func(call otto.FunctionCall) otto.Value {
			close(entered)
			<-release
			return otto.NullValue()
		})
	})
	<-entered
	for i := 0; i < 2; i++ { //asking twice changes nothing
		if err := g.StopRuntime("x", "alice", false); err != nil {
			t.Fatal(err)
		}
	}
	list := g.ListRuntimes("alice", false)
	if len(list) != 1 || !list[0].Stopping {
		t.Fatalf("list = %+v", list)
	}
	close(release)
	if reason := waitEnd(t, ended); reason != errForceStop {
		t.Errorf("reason = %v", reason)
	}
}

// The first reason a script is stopped for is the one reported
func TestFirstStopReasonCounts(t *testing.T) {
	g := registryGateway()
	ended := startScript(t, g, "x", "alice", `while (true) {}`, nil)
	rec, _ := g.vmReg.get("x")
	rec.stop(errTimeout)
	rec.stop(errForceStop)
	if reason := waitEnd(t, ended); reason != errTimeout {
		t.Errorf("reason = %v", reason)
	}
}

func TestRuntimeCPUUsage(t *testing.T) {
	g := registryGateway()
	busy := startScript(t, g, "busy", "alice", `var i = 0; while (true) { i++; }`, nil)
	idle := startScript(t, g, "idle", "alice", `delay(60000)`, nil)
	//On a machine with other work the busy script may get little of a CPU at first
	list := g.ListRuntimes("alice", false)
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); {
		time.Sleep(minUsageInterval + 300*time.Millisecond)
		list = g.ListRuntimes("alice", false)
		if len(list) != 2 {
			t.Fatalf("list = %+v", list)
		}
		if list[0].CPU == -1 || (list[0].CPU > 0 && list[0].CPUTime >= 0.2) {
			break
		}
	}
	if list[0].CPU != -1 { //-1 where the platform cannot tell
		if list[0].CPU <= 0 || list[0].CPU > 100 || list[0].CPUTime < 0.2 {
			t.Errorf("busy script = %+v", list[0])
		}
		if list[1].CPU >= list[0].CPU || list[1].CPUTime > 0.2 {
			t.Errorf("idle script = %+v", list[1])
		}
	}
	for _, id := range []string{"busy", "idle"} {
		if err := g.StopRuntime(id, "alice", false); err != nil {
			t.Error(err)
		}
	}
	waitEnd(t, busy)
	waitEnd(t, idle)
}

func TestPercentOf(t *testing.T) {
	cases := []struct {
		used, over time.Duration
		want       float64
	}{
		{time.Second, 2 * time.Second, 50},
		{3 * time.Second, 2 * time.Second, 100}, //clock granularity
		{-time.Second, 2 * time.Second, 0},
		{0, time.Second, 0},
	}
	for _, c := range cases {
		if got := percentOf(c.used, c.over); got != c.want {
			t.Errorf("percentOf(%v, %v) = %v, want %v", c.used, c.over, got, c.want)
		}
	}
}

// What running a script through the registry costs, thread lock included
func BenchmarkEnterVM(b *testing.B) {
	g := registryGateway()
	for i := 0; i < b.N; i++ {
		_, leave := g.enterVM(otto.New(), "x", "x.agi", "alice", RuntimeKindApp)
		leave()
	}
}

func BenchmarkNewVM(b *testing.B) {
	for i := 0; i < b.N; i++ {
		otto.New()
	}
}

// A script that has ended is remembered for a while, for those who could see
// it running
func TestRecentRuntimes(t *testing.T) {
	g := registryGateway()
	waitEnd(t, startScript(t, g, "a", "alice", `delay(20)`, nil))
	waitEnd(t, startScript(t, g, "b", "bob", `1`, nil))
	waitEnd(t, startScript(t, g, "a", "alice", `delay(30)`, nil)) //the same script again
	running := startScript(t, g, "c", "alice", `delay(60000)`, nil)

	names := func(list []VMInfo) string {
		s := ""
		for _, v := range list {
			s += v.ExecID
		}
		return s
	}
	if got := names(g.RecentRuntimes("alice", false)); got != "a" {
		t.Errorf("alice sees %q", got)
	}
	if got := names(g.RecentRuntimes("root", true)); got != "ba" {
		t.Errorf("an administrator sees %q", got)
	}
	a := g.RecentRuntimes("alice", false)[0]
	if a.ID != 3 || a.Duration < 25 || a.Duration > 5000 || time.Since(time.UnixMilli(a.Ended)) > 5*time.Second {
		t.Errorf("the last run is %+v", a)
	}
	if got := names(g.ListRuntimes("root", true)); got != "c" {
		t.Errorf("running: %q", got)
	}
	if got := g.vmReg.listRecent("root", true, time.Now().Add(recentRuntimeAge+time.Second)); len(got) != 0 {
		t.Errorf("still remembered later: %+v", got)
	}
	g.StopRuntime("c", "alice", false)
	waitEnd(t, running)
}

func TestRecentRuntimesAreLimited(t *testing.T) {
	r, start := newVMRegistry(), time.Now()
	add := func(name string, at time.Time) {
		r.remember(&VMRecord{ExecID: name, ScriptFile: name, StartTime: at}, at)
	}
	for i := 0; i < recentRuntimeMax+50; i++ {
		add(fmt.Sprint(i), start.Add(time.Duration(i)*time.Millisecond))
	}
	if n := len(r.recent); n != recentRuntimeMax {
		t.Errorf("%d scripts are remembered", n)
	}
	if _, ok := r.recent[recentKey{script: "0"}]; ok {
		t.Error("the oldest was kept")
	}
	if _, ok := r.recent[recentKey{script: fmt.Sprint(recentRuntimeMax + 49)}]; !ok {
		t.Error("the latest was dropped")
	}
	add("later", start.Add(time.Minute))
	if n := len(r.recent); n != 1 {
		t.Errorf("%d scripts are left a minute later", n)
	}
}
