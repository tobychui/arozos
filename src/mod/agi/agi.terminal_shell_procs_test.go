package agi

import (
	"fmt"
	"strings"
	"testing"
)

// fakeSysinfo stands in for the sysinfo library and userIsAdmin: three
// processes, 16 GiB of RAM with 4 used, up 3 days 4:05
const fakeSysinfo = `var __admin = true, __noLoadAvg = false;
	var userIsAdmin = function () { return __admin; };
	var sysinfo = {
		getSystemLoad: function () {
			return {uptime: 3 * 86400 + 4 * 3600 + 5 * 60 + 7, cores: 4, load: __noLoadAvg ? null : [0.5, 0.25, 1],
				cpu: {user: 3.2, system: 1, idle: 95.5, iowait: 0.3, other: 0}};
		},
		getRAMUsage: function () { return {used: 4 * 1073741824, total: 16 * 1073741824, percent: 25}; },
		getHostInfo: function () {
			return {os: "linux", arch: "arm64", platform: "Debian 12.5", kernel: "6.1.0-rpi7", cpu: "Cortex-A76", threads: 4};
		},
		getProcesses: function () {
			if (!__admin) throw new Error("Permission Denied: getProcesses requires admin permission");
			return [
				{pid: 1, ppid: 0, name: "init", user: "root", command: "init splash", state: "S", cpu: 0, time: 12.5,
					rss: 8 * 1048576, vms: 100 * 1048576, mem: 0.05, threads: 1, started: 0},
				{pid: 42, ppid: 1, name: "arozos", user: "WORKGROUP\\toby", command: "./arozos -port 8080", state: "R", cpu: 12.34,
					time: 3725.25, rss: 512 * 1048576, vms: 2048 * 1048576, mem: 3.1, threads: 20, started: 0},
				{pid: 7, ppid: 1, name: "sshd", user: "root", command: "sshd: sshd -D", state: "S", cpu: 0.5, time: 1,
					rss: 4 * 1048576, vms: 10 * 1048576, mem: 0.02, threads: 1, started: 0}
			];
		}
	};`

func topLine(pid int, user, cpu, mem, res, state, tm, cmd string) string {
	s := fmt.Sprintf("%7d %-8s %5s %5s %8s ", pid, user, cpu, mem, res)
	if state != "" {
		s += state + " "
	}
	return s + fmt.Sprintf("%9s %s", tm, cmd)
}

func TestTerminalShellProcesses(t *testing.T) {
	nonAdmin := fakeSysinfo + `__admin = false;`
	tasks := "Tasks:   3 total,   1 running,   2 sleeping,   0 stopped,   0 zombie\n"
	cpuLine := "%Cpu(s):   3.2 us,   1.0 sy,  95.5 id,   0.3 wa,   0.0 other\n"
	memLine := "MiB Mem :   16384.0 total,   12288.0 free,    4096.0 used\n"
	head := "    PID USER      %CPU  %MEM      RES S     TIME+ COMMAND\n"
	row42 := topLine(42, "toby", "12.3", "3.1", "524288", "R", "62:05.25", "arozos") + "\n"
	row7 := topLine(7, "root", "0.5", "0.0", "4096", "S", "0:01.00", "sshd") + "\n"
	row1 := topLine(1, "root", "0.0", "0.1", "8192", "S", "0:12.50", "init") + "\n"

	runShellCases(t, []shellCase{
		// uptime ("HH:MM:SS " cut off the front)
		{name: "uptime", setup: fakeSysinfo, lines: []string{"uptime | cut -c 11-"},
			out: "up 3 days,  4:05,  load average: 0.50, 0.25, 1.00\n"},
		{name: "uptime without a load average", setup: fakeSysinfo + `__noLoadAvg = true;`, lines: []string{"uptime | cut -c 11-"},
			out: "up 3 days,  4:05\n"},
		{name: "uptime -p", setup: fakeSysinfo, lines: []string{"uptime -p"}, out: "up 3 days, 4 hours, 5 minutes\n"},
		{name: "uptime of minutes", setup: fakeSysinfo + `sysinfo.getSystemLoad = function () { return {uptime: 125, load: null}; };`,
			lines: []string{"uptime | cut -c 11-; uptime -p"}, out: "up 2 min\nup 2 minutes\n"},
		{name: "uptime of a day and hours", setup: fakeSysinfo + `sysinfo.getSystemLoad = function () { return {uptime: 86400 + 3600, load: null}; };`,
			lines: []string{"uptime | cut -c 11-"}, out: "up 1 day,  1:00\n"},
		{name: "uptime -s", setup: fakeSysinfo, lines: []string{"uptime -s | grep -c '^[0-9]\\{4\\}-[0-9][0-9]-[0-9][0-9] [0-9:]\\{8\\}$'"}, out: "1\n"},
		{name: "uptime without sysinfo", lines: []string{"uptime"}, err: "not available", status: 1},

		// ps
		{name: "ps pid and name", setup: fakeSysinfo, lines: []string{"ps -o pid,comm --no-headers"},
			out: "      1 init\n      7 sshd\n     42 arozos\n"},
		{name: "ps default columns", setup: fakeSysinfo, lines: []string{"ps -p 42"},
			out: "    PID USER            TIME COMMAND\n     42 toby        01:02:05 ./arozos -port 8080\n"},
		{name: "ps labels and sort", setup: fakeSysinfo, lines: []string{"ps -o user=WHO,pid --sort=-pid"},
			out: "WHO          PID\ntoby          42\nroot           7\nroot           1\n"},
		{name: "ps empty labels drop the header", setup: fakeSysinfo, lines: []string{"ps -u root -o pid="},
			out: "      1\n      7\n"},
		{name: "ps by cpu", setup: fakeSysinfo, lines: []string{"ps --sort -%cpu -o pid="}, out: "     42\n      7\n      1\n"},
		{name: "ps -C", setup: fakeSysinfo, lines: []string{"ps -C sshd -o args="}, out: "sshd: sshd -D\n"},
		{name: "ps aux header", setup: fakeSysinfo, lines: []string{"ps aux | head -1"},
			out: "USER         PID  %CPU  %MEM       VSZ      RSS STAT START        TIME COMMAND\n"},
		{name: "ps -f", setup: fakeSysinfo, lines: []string{"ps -f -p 7"},
			out: "UID          PID    PPID  C START        TIME CMD\nroot           7       1  0     -    00:00:01 sshd: sshd -D\n"},
		{name: "ps finds nothing", setup: fakeSysinfo, lines: []string{"ps -p 99 -o pid"}, out: "    PID\n", status: 1},
		{name: "ps for non-admins", setup: nonAdmin, lines: []string{"ps"}, err: "for administrators", status: 1},
		{name: "ps bad field", setup: fakeSysinfo, lines: []string{"ps -o pid,bogus"}, err: "unknown output format field 'bogus'", status: 2},
		{name: "ps bad sort", setup: fakeSysinfo, lines: []string{"ps --sort=bogus"}, err: "unknown sort key", status: 2},

		// top in batch mode (not a terminal: one reading)
		{name: "top -b", setup: fakeSysinfo, lines: []string{"top | sed 1d"},
			out: tasks + cpuLine + memLine + "\n" + head + row42 + row7 + row1},
		{name: "top first line", setup: fakeSysinfo, lines: []string{"top | head -1 | sed 's/[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/T/'"},
			out: "top - T up 3 days,  4:05,  load average: 0.50, 0.25, 1.00\n"},
		{name: "top sorted by memory for some pids", setup: fakeSysinfo, lines: []string{"top -b -n 1 -o %MEM -p 1,7 | sed 1,6d"},
			out: row1 + row7},
		{name: "top -c and -u", setup: fakeSysinfo, lines: []string{"top -c -u toby | tail -n 1"},
			out: topLine(42, "toby", "12.3", "3.1", "524288", "R", "62:05.25", "./arozos -port 8080") + "\n"},
		{name: "top -i hides idle processes", setup: fakeSysinfo, lines: []string{"top -i | sed 1,6d"}, out: row42 + row7},
		{name: "top without states", setup: fakeSysinfo + `var __gp = sysinfo.getProcesses; sysinfo.getProcesses = function () {
				var l = __gp(); for (var i = 0; i < l.length; i++) l[i].state = ""; return l; };`,
			lines: []string{"top | sed -n '2p;6p;7p'"},
			out: "Tasks:   3 total\n    PID USER      %CPU  %MEM      RES     TIME+ COMMAND\n" +
				topLine(42, "toby", "12.3", "3.1", "524288", "", "62:05.25", "arozos") + "\n"},
		{name: "top for non-admins", setup: nonAdmin, lines: []string{"top | sed 1d"},
			out: cpuLine + memLine + "\nThe process list is for administrators.\n"},
		{name: "top two readings", setup: fakeSysinfo, lines: []string{"top -b -n 2 -d 0 | grep -c '^top - '"}, out: "2\n"},
		{name: "top bad delay", setup: fakeSysinfo, lines: []string{"top -d soon"}, err: "bad delay", status: 2},
		{name: "top bad count", setup: fakeSysinfo, lines: []string{"top -n 0"}, err: "bad iterations", status: 2},
		{name: "ps cuts rows to the terminal", setup: fakeSysinfo +
			`var __tty = true; __sh.hooks.terminal = function () { return {cols: 20, rows: 10, color: false}; };`,
			lines: []string{"ps -p 42 -o pid,args"}, out: "    PID COMMAND\n     42 ./arozos -po\n"},
		{name: "ps -w keeps them whole", setup: fakeSysinfo +
			`var __tty = true; __sh.hooks.terminal = function () { return {cols: 20, rows: 10, color: false}; };`,
			lines: []string{"ps -w -p 42 -o pid,args"}, out: "    PID COMMAND\n     42 ./arozos -port 8080\n"},
	})
}

func TestTerminalShellNeofetch(t *testing.T) {
	globals := fakeSysinfo + `var BUILD_VERSION = "2.020", USER_MODULES = ["Photo", "Music"], USERQUOTA_USED = 1536, USERQUOTA_TOTAL = -1;`
	term := func(cols int, color bool) string {
		return fmt.Sprintf(`var __tty = true; __sh.hooks.terminal = function () { return {cols: %d, rows: 30, color: %v}; };`, cols, color)
	}
	info := "alice@arozos\n------------\n" +
		"OS: ArozOS 2.020\nHost: Debian 12.5 arm64\nKernel: 6.1.0-rpi7\nUptime: 3 days, 4 hours, 5 minutes\n" +
		"Apps: 2 (WebApps you can open)\nShell: ash (ArozOS Terminal)\n"
	rest := "CPU: Cortex-A76 (4)\nCPU usage: 4.5%\nLoad: 0.50, 0.25, 1.00\nMemory: 4096MiB / 16384MiB (25%)\nStorage: 1.5K / unlimited\n"

	runShellCases(t, []shellCase{
		{name: "in a pipe", setup: globals, lines: []string{"neofetch | cat"}, out: info + rest},
		{name: "--stdout", setup: globals + term(100, true), lines: []string{"neofetch --stdout"},
			out: info + "Terminal: xterm 100x30\n" + rest},
		{name: "--off", setup: globals + term(100, false), lines: []string{"neofetch --off"},
			out: info + "Terminal: xterm 100x30\n" + rest},
		{name: "without the libraries", lines: []string{"neofetch --stdout | head -3"},
			out: "alice@arozos\n------------\nOS: ArozOS\n"},
		{name: "bad option", setup: globals, lines: []string{"neofetch -x"}, err: "unknown option -x", status: 2},
	})

	// on a terminal: the logo beside the information, cut to the width
	logo := []string{`        /\`, `       /  \`, `      / /\ \`, `     / /  \ \`, `    / /____\ \`, `   / ________ \`,
		`  / /        \ \`, ` / /          \ \`, `/_/            \_\`}
	plain := strings.Split(strings.TrimSuffix(info+"Terminal: xterm 60x30\n"+rest, "\n"), "\n")
	want := ""
	for i := 0; i < len(plain); i++ {
		art := ""
		if i < len(logo) {
			art = logo[i]
		}
		text := plain[i]
		if len(text) > 60-21 {
			text = text[:60-21]
		}
		want += fmt.Sprintf("%-21s%s\n", art, text)
	}
	cases := []struct {
		name, setup, want string
		contains          []string
	}{
		{name: "logo", setup: term(60, false), want: want},
		{name: "narrow terminal: no logo, lines cut", setup: term(20, false),
			contains: []string{"\nHost: Debian 12.5 ar\n", "\nMemory: 4096MiB / 16\n"}},
		{name: "colours and palette", setup: term(100, true),
			contains: []string{"\x1b[01;36malice\x1b[0m@\x1b[01;36marozos\x1b[0m", "\x1b[01;36mOS:\x1b[0m ArozOS",
				"\x1b[40m   \x1b[41m   ", "\x1b[107m   \x1b[0m\n"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vm, _ := newTerminalShellVM(t)
			if _, err := vm.Run(globals + tc.setup); err != nil {
				t.Fatal(err)
			}
			res := runShell(t, vm, "neofetch")
			if res.Status != 0 || res.Err != "" {
				t.Fatalf("neofetch = %+v", res)
			}
			if tc.want != "" && res.Out != tc.want {
				t.Errorf("got\n%s\nwant\n%s", res.Out, tc.want)
			}
			for _, s := range tc.contains {
				if !strings.Contains(res.Out, s) {
					t.Errorf("%q not in %q", s, res.Out)
				}
			}
		})
	}
}

// A terminal that cannot run full-screen programs gets one reading, cut to its width
func TestTerminalShellTopPrintsOnPlainTerminal(t *testing.T) {
	vm, _ := newTerminalShellVM(t)
	if _, err := vm.Run(fakeSysinfo + `var __tty = true; __sh.hooks.terminal = function () { return {cols: 40, rows: 10, color: false}; };`); err != nil {
		t.Fatal(err)
	}
	res := runShell(t, vm, "top")
	if res.Status != 0 || res.Err != "" || !strings.Contains(res.Out, "\n     42 toby      12.3   3.1   524288 R \n") {
		t.Fatalf("top = %+v", res)
	}
	for _, line := range strings.Split(res.Out, "\n") {
		if len(line) > 40 {
			t.Errorf("line wider than the terminal: %q", line)
		}
	}
}

func TestTerminalShellTopApp(t *testing.T) {
	vm, _ := newTerminalShellVM(t)
	if _, err := vm.Run(fakeSysinfo + termSetup("80", "[]") + fakeApp(`
		__app.slim = ask({op: "sample", commands: false});
		__app.full = ask({op: "sample", commands: true});
		__app.bad = ask({op: "kill", pid: 1});
		return 0;`)); err != nil {
		t.Fatal(err)
	}
	res := runShell(t, vm, "top -d 1.5 -o %MEM -u root")
	if res.Status != 0 || res.Out != "" || res.Err != "" {
		t.Fatalf("top = %+v", res)
	}
	v, err := vm.Run(`(function () {
		var a = __app, o = a.payload.options;
		if (a.app !== "top") return "app " + a.app;
		if (o.delay !== 1.5 || o.sort[0].key !== "mem" || !o.sort[0].desc || o.users[0] !== "root") return "options " + JSON.stringify(o);
		if (!a.slim.ok || !a.slim.admin || a.slim.procs.length !== 3) return "slim " + JSON.stringify(a.slim);
		if (a.slim.procs[0].command !== undefined) return "command lines sent when not asked";
		if (a.full.procs[1].command !== "./arozos -port 8080") return "full " + JSON.stringify(a.full.procs[1]);
		if (a.slim.header.length !== 4 || a.slim.header[0].indexOf("top - ") !== 0) return "header " + JSON.stringify(a.slim.header);
		if (a.bad.ok !== false) return "unknown request answered " + JSON.stringify(a.bad);
		return "";
	})()`)
	if err != nil {
		t.Fatal(err)
	}
	if s, _ := v.ToString(); s != "" {
		t.Error(s)
	}
}

// fakeAccounts stands in for the AGI account functions; the shell user is alice
const fakeAccountsJS = `var __admin = true, __users = {alice: "a", bob: "b"}, __calls = [];
	var userIsAdmin = function () { return __admin; };
	var __err = function (msg) { return new Error(msg); };
	var userExists = function (n) { if (!__admin) throw __err("Permission Denied: userExists require admin permission"); return __users.hasOwnProperty(n); };
	var changeUserPassword = function (n, pw, old) {
		__calls.push("chg " + n);
		if (n === "alice") { if (old !== __users.alice) throw __err("the current password is incorrect"); }
		else if (!__admin) throw __err("Permission Denied");
		else if (!__users.hasOwnProperty(n)) throw __err("user " + n + " does not exist");
		__users[n] = pw;
		return true;
	};
	var createUser = function (n, pw, g) { __calls.push("add " + n + " " + pw + " " + (g === undefined ? "-" : g)); __users[n] = pw; return true; };
	var removeUser = function (n) { __calls.push("del " + n); delete __users[n]; return true; };`

func TestTerminalShellAccounts(t *testing.T) {
	cases := []struct {
		name   string
		setup  string
		line   string
		out    string
		err    string
		status int
		check  string // JavaScript returning "" when the accounts are as expected
	}{
		{name: "passwd own", setup: termSetup("80", `["a", "n1", "n1"]`), line: "passwd",
			out:   "Changing password for alice\n\n\n\npasswd: password for alice changed\n",
			check: `return __users.alice !== "n1" ? "password " + __users.alice : __asked.length !== 3 || !__asked[0].secret || __asked[0].prompt !== "Current password: " ? JSON.stringify(__asked) : ""`},
		{name: "passwd mismatch", setup: termSetup("80", `["a", "n1", "n2"]`), line: "passwd",
			out: "Changing password for alice\n\n\n\n", err: "passwords don't match", status: 1, check: `return __users.alice !== "a" ? "changed" : ""`},
		{name: "passwd wrong current", setup: termSetup("80", `["x", "n1", "n1"]`), line: "passwd",
			out: "Changing password for alice\n\n\n\n", err: "passwd: the current password is incorrect", status: 1, check: `return __users.alice !== "a" ? "changed" : ""`},
		{name: "passwd empty", setup: termSetup("80", `["a", ""]`), line: "passwd",
			out: "Changing password for alice\n\n\n", err: "cannot be empty", status: 1},
		{name: "passwd given up", setup: termSetup("80", `["a"]`), line: "passwd",
			out: "Changing password for alice\n\n", err: "password for alice is unchanged", status: 1, check: `return __calls.length ? __calls.join() : ""`},
		{name: "passwd for another user", setup: termSetup("80", `["s", "s"]`), line: "passwd bob",
			out: "Changing password for bob\n\n\npasswd: password for bob changed by alice\n", check: `return __users.bob !== "s" ? "bob " + __users.bob : __asked.length !== 2 ? JSON.stringify(__asked) : ""`},
		{name: "passwd for another user as non-admin", setup: termSetup("80", `["s", "s"]`) + `__admin = false;`, line: "passwd bob",
			err: "only an administrator", status: 1, check: `return __asked.length ? "asked " + JSON.stringify(__asked) : ""`},
		{name: "passwd unknown user", setup: termSetup("80", `[]`), line: "passwd carol", err: "unknown user carol", status: 1},
		{name: "passwd from a pipe", line: "printf 'a\\nn3\\n' | passwd", out: "passwd: password for alice changed\n",
			check: `return __users.alice !== "n3" ? "password " + __users.alice : ""`},
		{name: "passwd without input", line: "passwd", err: "needs the terminal or a pipe", status: 1},
		{name: "passwd too many", line: "passwd a b", err: "too many arguments", status: 2},
		{name: "passwd without the function", setup: `changeUserPassword = undefined;`, line: "passwd", err: "cannot be changed here", status: 1},

		{name: "chpasswd", line: "printf 'bob:p1\\nbad\\ncarol:x\\nalice:y\\n\\n' | chpasswd", status: 1,
			err:   "chpasswd: line 2: missing ':'\nchpasswd: line 3: user carol does not exist\nchpasswd: line 4: use passwd for your own password\n",
			check: `return __users.bob !== "p1" || __users.alice !== "a" ? JSON.stringify(__users) : ""`},
		{name: "chpasswd keeps colons in the password", line: "echo 'bob:a:b' | chpasswd", check: `return __users.bob !== "a:b" ? __users.bob : ""`},
		{name: "chpasswd as non-admin", setup: `__admin = false;`, line: "echo bob:x | chpasswd", err: "only an administrator", status: 1,
			check: `return __users.bob !== "b" ? "changed" : ""`},

		{name: "adduser with a group", setup: termSetup("80", `["p", "p"]`), line: "adduser -G staff carol",
			out: "Changing password for carol\n\n\n", check: `return __calls.join() !== "add carol p staff" ? __calls.join() : ""`},
		{name: "adduser default group", setup: termSetup("80", `["p", "p"]`), line: "adduser carol",
			out: "Changing password for carol\n\n\n", check: `return __calls.join() !== "add carol p -" ? __calls.join() : ""`},
		{name: "adduser from a pipe", line: "echo secret | adduser dave", check: `return __users.dave !== "secret" ? JSON.stringify(__users) : ""`},
		{name: "adduser taken", setup: termSetup("80", `["p", "p"]`), line: "adduser bob", err: "user 'bob' already exists", status: 1,
			check: `return __asked.length ? "asked" : ""`},
		{name: "adduser given up", setup: termSetup("80", `[]`), line: "adduser carol",
			out: "Changing password for carol\n", err: "carol was not created", status: 1, check: `return __calls.length ? __calls.join() : ""`},
		{name: "adduser -D", line: "adduser -D carol", err: "every account needs a password", status: 2},
		{name: "adduser as non-admin", setup: `__admin = false;`, line: "echo p | adduser carol", err: "only an administrator", status: 1},
		{name: "adduser no name", line: "adduser", err: "missing user name", status: 2},

		{name: "deluser", line: "deluser bob", check: `return __users.bob !== undefined || __calls.join() !== "del bob" ? __calls.join() : ""`},
		{name: "deluser yourself", line: "deluser alice", err: "your own account", status: 1, check: `return __calls.length ? "removed" : ""`},
		{name: "deluser unknown", line: "deluser zed", err: "unknown user zed", status: 1},
		{name: "deluser as non-admin", setup: `__admin = false;`, line: "deluser bob", err: "only an administrator", status: 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vm, _ := newTerminalShellVM(t)
			if _, err := vm.Run(fakeAccountsJS + tc.setup); err != nil {
				t.Fatalf("setup: %v", err)
			}
			res := runShell(t, vm, tc.line)
			if res.Out != tc.out {
				t.Errorf("out = %q, want %q", res.Out, tc.out)
			}
			if tc.err == "" && res.Err != "" || tc.err != "" && !strings.Contains(res.Err, tc.err) {
				t.Errorf("err = %q, want %q", res.Err, tc.err)
			}
			if res.Status != tc.status {
				t.Errorf("status = %d, want %d", res.Status, tc.status)
			}
			if tc.check != "" {
				v, err := vm.Run(`(function () {` + tc.check + `})()`)
				if err != nil {
					t.Fatal(err)
				}
				if s, _ := v.ToString(); s != "" {
					t.Error(s)
				}
			}
		})
	}
}
