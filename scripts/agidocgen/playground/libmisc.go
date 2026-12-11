package playground

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/robertkrimen/otto"
)

func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func encodeForm(form map[string]string) string {
	v := url.Values{}
	for k, s := range form {
		v.Set(k, s)
	}
	return v.Encode()
}

// appdata reads the web root, which is web:/ in the playground.
func (r *run) injectAppdata(vm *otto.Otto) {
	inside := func(rel string) (string, bool) {
		clean := path.Clean("/" + rel)
		if strings.HasPrefix(path.Clean(rel), "..") {
			return "", false
		}
		return Clean("web:" + clean), true
	}
	vm.Set("_appdata_readfile", func(call otto.FunctionCall) otto.Value {
		rel, _ := argString(call, 0)
		p, ok := inside(rel)
		if !ok {
			return r.raise(vm, "AppdataError", errors.New("Path escape detected"))
		}
		if r.fs.IsDir(p) {
			return r.raise(vm, "AppdataError", errors.New("Cannot read from directory"))
		}
		b, err := r.fs.ReadFile(p)
		if err != nil {
			return r.raise(vm, "AppdataError", errors.New("File not exists"))
		}
		out, _ := vm.ToValue(string(b))
		return out
	})
	vm.Set("_appdata_listdir", func(call otto.FunctionCall) otto.Value {
		rel, _ := argString(call, 0)
		p, ok := inside(rel)
		if !ok {
			return r.raise(vm, "AppdataError", errors.New("Path escape detected"))
		}
		list, err := r.fs.ReadDir(p)
		if err != nil {
			return r.raise(vm, "AppdataError", errors.New("Directory not exists"))
		}
		results := []string{}
		for _, e := range list {
			results = append(results, strings.TrimPrefix(e.Vpath, "web:/"))
		}
		b, _ := json.Marshal(results)
		out, _ := vm.ToValue(string(b))
		return out
	})
	vm.Set("_appdata_getmodulelist", func(call otto.FunctionCall) otto.Value {
		b, _ := json.Marshal(r.loadedModules())
		out, _ := vm.ToValue(string(b))
		return out
	})
	vm.Run(`
		var appdata = {};
		appdata.readFile = _appdata_readfile;
		appdata.listDir = _appdata_listdir;
		appdata.getModuleList = function() {
			var raw = _appdata_getmodulelist();
			if (!raw) return [];
			try { return JSON.parse(raw); } catch(e) { return []; }
		};
	`)
}

// sysinfo answers with the values set in the Services window.
func (r *run) injectSysinfo(vm *otto.Otto) {
	s := r.req.Mocks.Sysinfo
	r.setJSONFunc(vm, "_sysinfo_getcpu", "sysinfo", "getCPUUsage", func() string { return jsonOr(s.CPU, "12.5") })
	r.setJSONFunc(vm, "_sysinfo_getram", "sysinfo", "getRAMUsage", func() string {
		return jsonOr(s.RAM, `{"used":3221225472,"total":8589934592,"percent":37.5}`)
	})
	r.setJSONFunc(vm, "_sysinfo_getnet", "sysinfo", "getNetworkUsage", func() string {
		return jsonOr(s.Network, `{"rxRate":125000,"txRate":48000,"rxTotal":5368709120,"txTotal":1073741824}`)
	})
	r.setJSONFunc(vm, "_sysinfo_getdisk", "sysinfo", "getDiskInfo", func() string {
		return jsonOr(s.Disks, `[{"Device":"/dev/sda1","Fstype":"ext4","MountPoint":"/","Used":42949672960,"Available":85899345920,"Total":128849018880,"UsedPercent":33.3}]`)
	})
	r.setJSONFunc(vm, "_sysinfo_gethost", "sysinfo", "getHostInfo", func() string {
		return jsonOr(s.Host, `{"os":"linux","arch":"arm64","platform":"Debian 12.5","kernel":"6.1.0-rpi7","cpu":"Cortex-A76","threads":4}`)
	})
	r.setJSONFunc(vm, "_sysinfo_getload", "sysinfo", "getSystemLoad", func() string {
		return jsonOr(s.Load, `{"uptime":266707,"cores":4,"load":[0.42,0.35,0.3],"cpu":{"user":6.5,"system":2.1,"idle":90.9,"iowait":0.5,"other":0}}`)
	})
	vm.Set("_sysinfo_getprocs", func(call otto.FunctionCall) otto.Value {
		if !r.req.User.Admin {
			return r.raise(vm, "PermissionDenied", errors.New("Permission Denied: getProcesses requires admin permission"))
		}
		v := jsonOr(s.Procs, `[{"pid":1,"ppid":0,"name":"init","user":"root","command":"init","state":"S","cpu":0,"time":12.5,"rss":8388608,"vms":104857600,"mem":0.1,"threads":1,"started":1765000000000},`+
			`{"pid":812,"ppid":1,"name":"arozos","user":"aroz","command":"./arozos -port 8080","state":"R","cpu":4.2,"time":3725.3,"rss":268435456,"vms":2147483648,"mem":3.1,"threads":24,"started":1765000100000}]`)
		r.call("sysinfo", "getProcesses", "", v, "Services window")
		out, _ := vm.ToValue(v)
		return out
	})
	vm.Run(`
		var sysinfo = {};
		sysinfo.getCPUUsage = function() {
			return JSON.parse(_sysinfo_getcpu());
		};
		sysinfo.getRAMUsage = function() {
			var raw = _sysinfo_getram();
			try { return JSON.parse(raw); } catch(e) { return {used: -1, total: -1, percent: 0}; }
		};
		sysinfo.getNetworkUsage = function() {
			var raw = _sysinfo_getnet();
			try { return JSON.parse(raw); } catch(e) { return {rxRate: 0, txRate: 0, rxTotal: 0, txTotal: 0}; }
		};
		sysinfo.getDiskInfo = function() {
			var raw = _sysinfo_getdisk();
			try { return JSON.parse(raw); } catch(e) { return []; }
		};
		sysinfo.getHostInfo = function() { return JSON.parse(_sysinfo_gethost()); };
		sysinfo.getSystemLoad = function() { return JSON.parse(_sysinfo_getload()); };
		sysinfo.getProcesses = function() { return JSON.parse(_sysinfo_getprocs()); };
	`)
}

// setJSONFunc defines a native function that returns a JSON string and
// records the call.
func (r *run) setJSONFunc(vm *otto.Otto, name, lib, fn string, value func() string) {
	vm.Set(name, func(call otto.FunctionCall) otto.Value {
		v := value()
		r.call(lib, fn, "", v, "Services window")
		out, _ := vm.ToValue(v)
		return out
	})
}

func jsonOr(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

func (r *run) injectShare(vm *otto.Otto) {
	raise := func(msg string) otto.Value {
		return r.raise(vm, "ShareError", errors.New(msg))
	}
	find := func(match func(Share) bool) *Share {
		r.mu.Lock()
		defer r.mu.Unlock()
		now := time.Now().Unix()
		for i := range r.state.Shares {
			s := &r.state.Shares[i]
			if s.ExpireAt > 0 && s.ExpireAt < now {
				continue
			}
			if match(*s) {
				cp := *s
				return &cp
			}
		}
		return nil
	}
	owner := r.req.User.Username
	vm.Set("_share_file", func(call otto.FunctionCall) otto.Value {
		p, ok := argString(call, 0)
		if !ok {
			return raise("no file path given to share")
		}
		p = Clean(p)
		if !r.canRead(p) || !r.fs.Exists(p) {
			return raise("share failed: file not exists")
		}
		timeout, _ := call.Argument(1).ToInteger()
		if s := find(func(s Share) bool { return s.Vpath == p && s.Owner == owner }); s != nil && timeout <= 0 {
			out, _ := vm.ToValue(s.UUID)
			return out
		}
		sh := Share{UUID: newUUID(), Vpath: p, Owner: owner, Permission: "anyone"}
		if timeout > 0 {
			sh.ExpireAt = time.Now().Unix() + timeout
		}
		r.mu.Lock()
		r.state.Shares = append(r.state.Shares, sh)
		r.mu.Unlock()
		r.log("agi", "agi", "Share created: /share/"+sh.UUID+" -> "+p)
		out, _ := vm.ToValue(sh.UUID)
		return out
	})
	vm.Set("_share_removeShare", func(call otto.FunctionCall) otto.Value {
		id, ok := argString(call, 0)
		if !ok {
			return raise("no share UUID given")
		}
		err := r.locked(func() error {
			for i, s := range r.state.Shares {
				if s.UUID == id {
					if s.Owner != owner && !r.req.User.Admin {
						return errors.New("permission denied")
					}
					r.state.Shares = append(r.state.Shares[:i], r.state.Shares[i+1:]...)
					return nil
				}
			}
			return errors.New("share UUID not exists")
		})
		if err != nil {
			return raise("failed to remove share: " + err.Error())
		}
		return otto.TrueValue()
	})
	vm.Set("_share_getShareUUID", func(call otto.FunctionCall) otto.Value {
		p, _ := argString(call, 0)
		s := find(func(s Share) bool { return s.Vpath == Clean(p) && s.Owner == owner })
		//A file that is not shared has no share UUID: null
		if s == nil {
			return otto.NullValue()
		}
		out, _ := vm.ToValue(s.UUID)
		return out
	})
	vm.Set("_share_checkShareExists", func(call otto.FunctionCall) otto.Value {
		id, _ := argString(call, 0)
		return boolValue(find(func(s Share) bool { return s.UUID == id }) != nil)
	})
	vm.Set("_share_checkSharePermission", func(call otto.FunctionCall) otto.Value {
		id, _ := argString(call, 0)
		s := find(func(s Share) bool { return s.UUID == id })
		if s == nil {
			return otto.NullValue()
		}
		out, _ := vm.ToValue(s.Permission)
		return out
	})
	vm.Set("_share_fileIsShared", func(call otto.FunctionCall) otto.Value {
		p, _ := argString(call, 0)
		return boolValue(find(func(s Share) bool { return s.Vpath == Clean(p) && s.Owner == owner }) != nil)
	})
	vm.Run(`
		var share = {};
		share.shareFile = _share_file;
		share.removeShare = _share_removeShare;
		share.checkShareExists = _share_checkShareExists;
		share.fileIsShared = _share_fileIsShared;
		share.getFileShareUUID = _share_getShareUUID;
		share.checkSharePermission = _share_checkSharePermission;
	`)
}

func (r *run) injectNotification(vm *otto.Otto, script string) {
	u := r.req.User
	send := func(to []string, title, msg, priority string) {
		r.mu.Lock()
		for _, t := range to {
			r.res.Notifications = append(r.res.Notifications, Notification{To: t, Title: title, Message: msg, Priority: priority})
		}
		r.mu.Unlock()
		r.log("agi", "agi", "Notification to "+strings.Join(to, ", ")+": "+title)
	}
	priorityOf := func(v otto.Value) string {
		if v.IsUndefined() {
			return "medium"
		}
		s, _ := v.ToString()
		return s
	}
	vm.Set("_notification_send", func(call otto.FunctionCall) otto.Value {
		title, _ := argString(call, 0)
		if title == "undefined" {
			return r.raise(vm, "NotificationError", errors.New("title is undefined"))
		}
		msg, _ := argString(call, 1)
		if msg == "undefined" {
			msg = ""
		}
		send([]string{u.Username}, title, msg, priorityOf(call.Argument(2)))
		return otto.TrueValue()
	})
	vm.Set("_notification_sendToUser", func(call otto.FunctionCall) otto.Value {
		if !u.Admin {
			return r.raise(vm, "NotificationError", errors.New("Permission Denied: sendToUser require admin permission"))
		}
		to, _ := argString(call, 0)
		if to == "undefined" {
			return r.raise(vm, "NotificationError", errors.New("username is undefined"))
		}
		r.mu.Lock()
		exists := containsString(r.state.Users, to)
		r.mu.Unlock()
		if !exists {
			return r.raise(vm, "NotificationError", errors.New(to+" does not exist"))
		}
		title, _ := argString(call, 1)
		if title == "undefined" {
			return r.raise(vm, "NotificationError", errors.New("title is undefined"))
		}
		msg, _ := argString(call, 2)
		if msg == "undefined" {
			msg = ""
		}
		send([]string{to}, title, msg, priorityOf(call.Argument(3)))
		return otto.TrueValue()
	})
	vm.Run(`
		var notification = {};
		notification.PRIORITY_LOW = "low";
		notification.PRIORITY_MEDIUM = "medium";
		notification.PRIORITY_HIGH = "high";
		notification.send = _notification_send;
		notification.sendToUser = _notification_sendToUser;
	`)
}

// scheduler keeps the registered tasks in the stored state; the playground
// never runs them.
func (r *run) injectScheduler(vm *otto.Otto, script string) {
	u := r.req.User
	allowed := !r.req.Mocks.SchedulerDenied
	vm.Set("_scheduler_hasPermission", func(call otto.FunctionCall) otto.Value { return boolValue(allowed) })
	vm.Set("_scheduler_registered", func(call otto.FunctionCall) otto.Value {
		name, _ := argString(call, 0)
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, t := range r.state.Tasks {
			if t.Name == name && t.Owner == u.Username {
				return otto.TrueValue()
			}
		}
		return otto.FalseValue()
	})
	vm.Set("_scheduler_register", func(call otto.FunctionCall) otto.Value {
		if !allowed {
			return r.raise(vm, "SchedulerError", errors.New("Permission Denied: user cannot register scheduled tasks"))
		}
		name, _ := argString(call, 0)
		app, _ := argString(call, 1)
		interval, _ := call.Argument(2).ToInteger()
		desc, _ := argString(call, 3)
		target, _ := argString(call, 4)
		if name == "undefined" || name == "" {
			return r.raise(vm, "SchedulerError", errors.New("task name not given"))
		}
		if app == "undefined" || app == "" {
			return r.raise(vm, "SchedulerError", errors.New("app name not given"))
		}
		if interval <= 0 {
			return r.raise(vm, "SchedulerError", errors.New("interval is not a number"))
		}
		if target == "undefined" || target == "" {
			target = path.Base(script)
		}
		full := Clean(path.Join(path.Dir(script), target))
		if !r.fs.Exists(full) {
			return r.raise(vm, "SchedulerError", errors.New("app script not found: "+full))
		}
		err := r.locked(func() error {
			for _, t := range r.state.Tasks {
				if t.Name == name && t.Owner == u.Username {
					return errors.New("task name already occupied: " + name)
				}
			}
			r.state.Tasks = append(r.state.Tasks, Task{Name: name, App: app, Interval: interval, Description: desc, Script: full, Owner: u.Username})
			sort.Slice(r.state.Tasks, func(i, j int) bool { return r.state.Tasks[i].Name < r.state.Tasks[j].Name })
			return nil
		})
		if err != nil {
			return r.raise(vm, "SchedulerError", err)
		}
		return otto.TrueValue()
	})
	vm.Set("_scheduler_unregister", func(call otto.FunctionCall) otto.Value {
		name, _ := argString(call, 0)
		err := r.locked(func() error {
			for i, t := range r.state.Tasks {
				if t.Name == name && t.Owner == u.Username {
					r.state.Tasks = append(r.state.Tasks[:i], r.state.Tasks[i+1:]...)
					return nil
				}
			}
			return errors.New("job not found: " + name)
		})
		if err != nil {
			return r.raise(vm, "SchedulerError", err)
		}
		return otto.TrueValue()
	})
	vm.Run(`
		var scheduler = {};
		scheduler.hasPermission = _scheduler_hasPermission;
		scheduler.registered = _scheduler_registered;
		scheduler.register = _scheduler_register;
		scheduler.unregister = _scheduler_unregister;
	`)
}
