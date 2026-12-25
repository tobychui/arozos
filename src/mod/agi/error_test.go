package agi

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
)

// newRaiseTestVM returns a VM with a native function fail(name, message) that
// fails through RaiseError, the way every AGI library function does
func newRaiseTestVM(g *Gateway) *otto.Otto {
	vm := otto.New()
	vm.Set("fail", func(call otto.FunctionCall) otto.Value {
		name, _ := call.Argument(0).ToString()
		msg, _ := call.Argument(1).ToString()
		var err error
		if msg != "undefined" {
			err = errors.New(msg)
		}
		return g.RaiseError(vm, name, err)
	})
	return vm
}

func TestRaiseErrorThrowsCatchableError(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string
	}{
		{"name and message", `fail("FileLibError", "disk full")`, "FileLibError|disk full|true"},
		{"nil error", `fail("AGIError")`, "AGIError|unknown error|true"},
		{"from a nested function", `(function(){ fail("ZipLibError", "bad zip"); })()`, "ZipLibError|bad zip|true"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm := newRaiseTestVM(minimalGateway())
			val, err := vm.Run(`var r = "not thrown"; try { ` + c.script + `; } catch (e) { r = e.name + "|" + e.message + "|" + (e instanceof Error); } r;`)
			if err != nil {
				t.Fatalf("the error escaped the try block: %v", err)
			}
			if got, _ := val.ToString(); got != c.want {
				t.Errorf("caught %q, want %q", got, c.want)
			}
		})
	}
}

// An error the script does not catch ends it, and vm.Run reports it with its name
func TestRaiseErrorUncaughtEndsScript(t *testing.T) {
	vm := newRaiseTestVM(minimalGateway())
	_, err := vm.Run(`var after = false; fail("HTTPError", "connection refused"); after = true;`)
	if err == nil || !strings.HasPrefix(err.Error(), "HTTPError: connection refused") {
		t.Fatalf("vm.Run error = %v, want HTTPError: connection refused", err)
	}
	if after, _ := vm.Get("after"); after.String() != "false" {
		t.Errorf("the script kept running after an uncaught error")
	}
}

func TestRaiseErrorfFormatsMessage(t *testing.T) {
	g := minimalGateway()
	vm := otto.New()
	vm.Set("fail", func(call otto.FunctionCall) otto.Value {
		return g.RaiseErrorf(vm, errNameAGI, "table %s has %d rows", "logs", 3)
	})
	_, err := vm.Run(`fail()`)
	if err == nil || err.Error() != "AGIError: table logs has 3 rows" {
		t.Errorf("error = %v, want AGIError: table logs has 3 rows", err)
	}
}

// The page shipped with the system has to render, and to show what a script
// says as text
func TestRenderErrorTemplate(t *testing.T) {
	t.Chdir("../..") //the page is read from system/agi/
	g := &Gateway{Option: &AgiSysInfo{BuildVersion: "stable", InternalVersion: "1.2.3"}}
	rec := httptest.NewRecorder()
	g.RenderErrorTemplate(rec, "Error: <b>broken</b>", "web/App/script.js")

	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status %d, want 500", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{"<html", "Error: &lt;b&gt;broken&lt;/b&gt;", "web/App/script.js", "stable rev 1.2.3", AgiVersion} {
		if !strings.Contains(body, want) {
			t.Errorf("the page does not have %q", want)
		}
	}
}

// The log line names the script and user: from the VM registry for a running
// request, from the VM's own globals otherwise
func TestScriptOwner(t *testing.T) {
	cases := []struct {
		name       string
		registered bool
		globals    map[string]string
		wantScript string
		wantUser   string
	}{
		{"registered VM", true, map[string]string{"EXECUTION_ID": "exec-1", "__FILE__": "spoofed.agi", "USERNAME": "mallory"}, "web/App/run.agi", "alice"},
		{"unregistered VM", false, map[string]string{"EXECUTION_ID": "exec-2", "__FILE__": "web/App/init.agi", "USERNAME": "bob"}, "web/App/init.agi", "bob"},
		{"bare VM", false, map[string]string{}, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			g := minimalGateway()
			g.vmReg = newVMRegistry()
			if c.registered {
				g.vmReg.register(&VMRecord{ExecID: "exec-1", ScriptFile: "web/App/run.agi", Username: "alice", StartTime: time.Now()})
			}
			vm := otto.New()
			for k, v := range c.globals {
				vm.Set(k, v)
			}
			script, username := g.scriptOwner(vm)
			if script != c.wantScript || username != c.wantUser {
				t.Errorf("scriptOwner = (%q, %q), want (%q, %q)", script, username, c.wantScript, c.wantUser)
			}
		})
	}
}

func TestVMRegistryGet(t *testing.T) {
	reg := newVMRegistry()
	reg.register(&VMRecord{ExecID: "a", ScriptFile: "x.agi", Username: "alice"})
	if rec, ok := reg.get("a"); !ok || rec.ScriptFile != "x.agi" {
		t.Errorf("get(a) = %v, %v; want the registered record", rec, ok)
	}
	for _, id := range []string{"", "missing"} {
		if _, ok := reg.get(id); ok {
			t.Errorf("get(%q) found a record", id)
		}
	}
	reg.unregister("a")
	if _, ok := reg.get("a"); ok {
		t.Error("get found a record after unregister")
	}
}
