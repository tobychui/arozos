package agi

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
)

// The Terminal WebApp's shell mode (web/Terminal/backend/shell) is plain AGI
// JavaScript.  These tests load it into a VM with a real filelib, as
// session.agi does, and run command lines against a temporary drive "test:/".

var terminalShellFiles = []string{"shell.js", "applets.js", "text.js", "awk.js", "files.js", "archive.js", "system.js", "tools.js", "interactive.js", "procs.js", "accounts.js", "media.js"}

// terminalShellLibs are the AGI libraries loaded into the test VM; the sqlite
// test adds its library on the platforms that have it.
var terminalShellLibs = []func(*Gateway, *static.AgiLibInjectionPayload){
	(*Gateway).injectFileLibFunctions,
	(*Gateway).injectZipFileLibFunctions,
}

func newTerminalShellVM(t *testing.T) (*otto.Otto, string) {
	t.Helper()
	u, dir := newFsTestUser(t)
	vm := otto.New()
	payload := &static.AgiLibInjectionPayload{VM: vm, User: u}
	g := minimalGateway()
	for _, inject := range terminalShellLibs {
		inject(g, payload)
	}
	if err := installJSExtensions(vm); err != nil {
		t.Fatalf("installJSExtensions: %v", err)
	}
	for _, f := range terminalShellFiles {
		src, err := os.ReadFile(filepath.Join("..", "..", "web", "Terminal", "backend", "shell", f))
		if err != nil {
			t.Fatalf("reading %s: %v", f, err)
		}
		if _, err := vm.Run(string(src)); err != nil {
			t.Fatalf("loading %s: %v", f, err)
		}
	}
	_, err := vm.Run(`
		var __sleptMs = 0, __stopAfter = -1, __checks = 0, __cleared = 0;
		var __sh = TermShell.create({fs: filelib, user: "alice", home: "test:/", hooks: {
			interrupted: function () { __checks++; return __stopAfter >= 0 && __checks > __stopAfter; },
			sleep: function (ms) { __sleptMs += ms; },
			clear: function () { __cleared++; }
		}});`)
	if err != nil {
		t.Fatalf("creating the shell: %v", err)
	}
	return vm, dir
}

type shellResult struct {
	Out         string `json:"out"`
	Err         string `json:"err"`
	Status      int    `json:"status"`
	Incomplete  bool   `json:"incomplete"`
	Exit        bool   `json:"exit"`
	Interrupted bool   `json:"interrupted"`
}

// runShell runs each line in turn, as if typed, and returns the output of
// all of them with the result of the last one.
func runShell(t *testing.T, vm *otto.Otto, lines ...string) shellResult {
	t.Helper()
	enc, _ := json.Marshal(lines)
	vm.Set("__lines", string(enc))
	v, err := vm.Run(`(function () {
		var lines = JSON.parse(__lines), o = [], e = [], r = {};
		var io = {out: function (s) { o.push(s); }, err: function (s) { e.push(s); }, tty: typeof __tty !== "undefined" && __tty};
		for (var i = 0; i < lines.length; i++) r = __sh.run(lines[i], io);
		return JSON.stringify({out: o.join(""), err: e.join(""),
			status: r.status === undefined ? -1 : r.status,
			incomplete: !!r.incomplete, exit: !!r.exit, interrupted: !!r.interrupted});
	})()`)
	if err != nil {
		t.Fatalf("running %q: %v", lines, err)
	}
	var res shellResult
	s, _ := v.ToString()
	if err := json.Unmarshal([]byte(s), &res); err != nil {
		t.Fatalf("decoding result %q: %v", s, err)
	}
	return res
}

// writeTree creates files under dir from a map of slash paths to content; a
// path ending in "/" is an empty folder
func writeTree(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if strings.HasSuffix(name, "/") {
			if err := os.MkdirAll(p, 0755); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTerminalShell(t *testing.T) {
	cases := []shellCase{
		// words, quoting and parameters
		{name: "quoting", lines: []string{`echo "a  b" 'c  d' e\ f`}, out: "a  b c  d e f\n"},
		{name: "variables", lines: []string{`X=hello; echo $X ${X}! "${X}"`}, out: "hello hello! hello\n"},
		{name: "defaults", lines: []string{`X=abc; unset Y; echo ${Y:-def} ${Y-dash} ${#X} ${X:+alt} ${Y:+alt}end`}, out: "def dash 3 alt end\n"},
		{name: "assign default", lines: []string{`echo ${Z:=zz}; echo $Z`}, out: "zz\nzz\n"},
		{name: "pattern removal", lines: []string{`f=dir/sub/file.tar.gz; echo ${f##*/} ${f#*/} ${f%.*} ${f%%.*}`},
			out: "file.tar.gz sub/file.tar.gz dir/sub/file.tar dir/sub/file\n"},
		{name: "field splitting", lines: []string{`X="a b  c"; for w in $X; do echo "[$w]"; done; for w in "$X"; do echo "[$w]"; done`},
			out: "[a]\n[b]\n[c]\n[a b  c]\n"},
		{name: "empty fields", lines: []string{`E=; set -- $E x "" y; echo $#`}, out: "3\n"},
		{name: "quoted at", lines: []string{`f() { for a in "$@"; do echo "<$a>"; done; echo n=$#; }; f "a b" c; f`},
			out: "<a b>\n<c>\nn=2\nn=0\n"},
		{name: "command substitution", lines: []string{`echo "x$(echo hi; echo there)y"`}, out: "xhi\ntherey\n"},
		{name: "backticks", lines: []string{"echo `echo a`b"}, out: "ab\n"},
		{name: "nested quotes", lines: []string{`echo "$(echo "inner quoted")"`}, out: "inner quoted\n"},
		{name: "arithmetic", lines: []string{`i=5; echo $((i*2+1)) $(( (1+2)**2 )) $((7/2)) $((-7/2)) $((7%3)) $((1<2 && 2>3)) $((0x10)) $((i>3 ? 10 : 20))`},
			out: "11 9 3 -3 1 0 16 10\n"},
		{name: "division by zero", lines: []string{`echo $((1/0))`}, err: "division by zero", status: 1},
		{name: "tilde", lines: []string{`echo ~ ~/x`}, out: "test:/ test:/x\n"},

		// lists, status and pipelines
		{name: "status", lines: []string{`false; echo $?; true && echo yes; false || echo no; ! true; echo $?`}, out: "1\nyes\nno\n1\n"},
		{name: "not found", lines: []string{`nosuch arg`}, err: "nosuch: command not found", status: 127},
		{name: "pipeline", lines: []string{`printf 'a\nb\nc\n' | grep -v b | wc -l`}, out: "2\n"},
		{name: "last stage in shell", lines: []string{`n=0; printf '1\n2\n3\n' | while read x; do n=$((n+x)); done; echo $n`}, out: "6\n"},
		{name: "subshell isolation", lines: []string{`X=1; (X=2; cd ..); echo $X; pwd`}, out: "1\ntest:/\n"},
		{name: "group", lines: []string{`{ echo a; echo b; } | wc -l`}, out: "2\n"},

		// redirection
		{name: "write and append", lines: []string{`echo hi > f.txt; echo there >> f.txt; cat f.txt; cat < f.txt | wc -l`}, out: "hi\nthere\n2\n"},
		{name: "stderr to file", lines: []string{`ls nope 2> err.txt; cat err.txt`}, out: "ls: nope: No such file or directory\n"},
		{name: "stderr into pipe", lines: []string{`ls nope 2>&1 | wc -l`}, out: "1\n"},
		{name: "dev null", lines: []string{`ls nope 2>/dev/null; echo $?`}, out: "2\n"},
		{name: "both to file", lines: []string{`{ echo out; echo err >&2; } &> both; cat both`}, out: "out\nerr\n"},
		{name: "missing folder", lines: []string{`echo x > nodir/f`}, err: "nodir/f: No such file or directory", status: 1},
		{name: "heredoc", lines: []string{"X=world; cat <<EOF\nhello $X\n  'q' \\$X\nEOF"}, out: "hello world\n  'q' $X\n"},
		{name: "quoted heredoc", lines: []string{"cat <<'EOF'\n$X `x`\nEOF"}, out: "$X `x`\n"},
		{name: "heredoc strip tabs", lines: []string{"cat <<-EOF\n\tindented\n\tEOF"}, out: "indented\n"},
		{name: "heredoc in pipe", lines: []string{"cat <<EOF | wc -l\na\nb\nEOF"}, out: "2\n"},
		{name: "here string", lines: []string{`wc -w <<< "a b c"`}, out: "3\n"},

		// compound commands
		{name: "if elif else", lines: []string{`x=2; if [ $x -eq 1 ]; then echo one; elif [ $x -eq 2 ]; then echo two; else echo other; fi`}, out: "two\n"},
		{name: "while", lines: []string{`i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done`}, out: "0\n1\n2\n"},
		{name: "until", lines: []string{`i=3; until [ $i -eq 0 ]; do i=$((i-1)); done; echo $i`}, out: "0\n"},
		{name: "break continue", lines: []string{`for i in 1 2 3 4 5; do if [ $i = 2 ]; then continue; fi; if [ $i = 4 ]; then break; fi; echo $i; done`},
			out: "1\n3\n"},
		{name: "break 2", lines: []string{`for a in 1 2; do for b in x y; do echo $a$b; break 2; done; done`}, out: "1x\n"},
		{name: "case", lines: []string{`for f in a.txt b.md c; do case $f in *.txt|*.log) echo "$f text";; *.md) echo "$f doc";; *) echo "$f other";; esac; done`},
			out: "a.txt text\nb.md doc\nc other\n"},
		{name: "local and return", lines: []string{`g() { local v=inner; echo $v; return 3; }; v=outer; g; echo $? $v`}, out: "inner\n3 outer\n"},
		{name: "recursion", lines: []string{`fact() { if [ $1 -le 1 ]; then echo 1; else echo $(( $1 * $(fact $(( $1 - 1 ))) )); fi; }; fact 5`}, out: "120\n"},
		{name: "function keyword", lines: []string{`function hi { echo "hi $1"; }; hi you`}, out: "hi you\n"},
		{name: "alias", lines: []string{`alias hi='echo hello'`, `hi there`}, out: "hello there\n"},
		{name: "eval", lines: []string{`cmd='echo evaluated'; eval $cmd`}, out: "evaluated\n"},
		{name: "read fields", lines: []string{`echo "one two three" | { read a b; echo "$a|$b"; }`}, out: "one|two three\n"},
		{name: "test", files: map[string]string{"f": "x", "d/": ""},
			lines: []string{`[ -f f ] && echo f; [ -d d ] && echo d; [ -e nope ] || echo none; [ -z "" ] && echo z; [ a != b ] && echo ne; test 3 -gt 2 -a 1 -lt 2 && echo and; [ -s f ] && echo s`},
			out:   "f\nd\nnone\nz\nne\nand\ns\n"},
		{name: "printf", lines: []string{`printf '%5s|%-3s|%03d|%.2f|%x|%%\n' ab c 7 3.14159 255; printf '%s-' a b c; echo`},
			out: "   ab|c  |007|3.14|ff|%\na-b-c-\n"},
		{name: "echo flags", lines: []string{`echo -n a; echo -e 'b\tc'`}, out: "ab\tc\n"},

		// input split over several lines
		{name: "continued pipe", lines: []string{`echo ab |`, `wc -c`}, out: "3\n"},
		{name: "continued if", lines: []string{`if true`, `then echo yes`, `fi`}, out: "yes\n"},
		{name: "continued quote", lines: []string{`echo "a`, `b"`}, out: "a\nb\n"},
		{name: "syntax error", lines: []string{`fi`}, err: "syntax error near unexpected token `fi'", status: 2},
		{name: "syntax error then fine", lines: []string{`echo )`, `echo ok`}, out: "ok\n", err: "syntax error"},

		// scripts
		{name: "source with arguments", files: map[string]string{"lib.sh": "greet() { echo hi $1; }\nV=$1\n"},
			lines: []string{`. lib.sh arg1; greet bob; echo $V`}, out: "hi bob\narg1\n"},
		{name: "sh script", files: map[string]string{"s.sh": "#!/bin/sh\necho in script $1\nexit 4\necho never\n"},
			lines: []string{`sh s.sh x; echo $?`}, out: "in script x\n4\n"},
		{name: "script run by its path", files: map[string]string{"tools/build.ash": "echo $0 got $1\nexit 3\n"},
			lines: []string{`./tools/build.ash x; echo $?; cd tools; ./build.ash; echo $?`}, out: "./tools/build.ash got x\n3\n./build.ash got\n3\n"},
		{name: "missing script path", lines: []string{`./nope.ash`}, err: "sh: ./nope.ash: No such file or directory", status: 127},
		{name: "folder as a script", files: map[string]string{"d/": ""}, lines: []string{`./d`}, err: "sh: ./d: Is a directory", status: 126},
		{name: "sh -c", lines: []string{`sh -c 'echo $0 $1' zero one`}, out: "zero one\n"},
		{name: "crlf script", files: map[string]string{"c.sh": "echo a\r\necho b\r\n"}, lines: []string{`sh c.sh`}, out: "a\nb\n"},

		// files
		// * skips dotfiles, a pattern that starts with "." matches them
		{name: "glob", files: map[string]string{"a.txt": "", "b.txt": "", "c.md": "", ".h.txt": ""},
			lines: []string{`echo *.txt; echo *.none; echo "*.txt"; echo .*.txt`}, out: "a.txt b.txt\n*.none\n*.txt\n.h.txt\n"},
		{name: "glob in folder", files: map[string]string{"sub/x.go": "", "sub/y.go": "", "sub/z.md": ""},
			lines: []string{`echo sub/*.go; echo test:/sub/?.md; echo */`}, out: "sub/x.go sub/y.go\ntest:/sub/z.md\nsub/\n"},
		{name: "cd and pwd", files: map[string]string{"d1/d2/": ""},
			lines: []string{`cd d1/d2; pwd; cd ..; pwd; cd -; cd; pwd; cd /d1; pwd`}, out: "test:/d1/d2\ntest:/d1\ntest:/d1/d2\ntest:/\ntest:/d1\n"},
		{name: "cd missing", lines: []string{`cd nope`}, err: "cd: nope: No such file or directory", status: 1},
		{name: "ls", files: map[string]string{"a.txt": "", "d/x": "", ".hidden": ""},
			lines: []string{`ls; ls -a | wc -l; ls -A; ls d; ls -a d`}, out: "a.txt\nd\n4\n.hidden\na.txt\nd\nx\n.\n..\nx\n"},
		{name: "mkdir and rm", lines: []string{`mkdir -p a/b/c; touch a/b/c/f; rm a; echo $?; rm -r a; ls | wc -l`},
			out: "1\n0\n", err: "cannot remove 'a': Is a directory"},
		{name: "mkdir needs parent", lines: []string{`mkdir x/y`}, err: "No such file or directory", status: 1},
		{name: "rm refuses root", lines: []string{`rm -rf /; rm -rf .`}, err: "refusing to remove", status: 1},
		{name: "cp and mv", files: map[string]string{"src/f1": "one\n", "src/sub/f2": "two\n"},
			lines: []string{`cp -r src dst; cat dst/f1 dst/sub/f2; mv dst moved; ls; cat moved/sub/f2`},
			out:   "one\ntwo\nmoved\nsrc\ntwo\n"},
		{name: "hidden files move along", files: map[string]string{"src/.metadata/.cache/t.jpg": "j", "src/.dot": "d", "src/f": "f"},
			lines: []string{`cp -r src copy; cat copy/.dot copy/.metadata/.cache/t.jpg; mv src moved; cat moved/.dot; rm -r copy moved; ls | wc -l`},
			out:   "djd0\n"},
		{name: "cp same file", files: map[string]string{"f": "x"}, lines: []string{`cp f f`}, err: "are the same file", status: 1},
		{name: "cp into itself", files: map[string]string{"d/f": "x"}, lines: []string{`cp -r d d/inner`}, err: "into itself", status: 1},
		{name: "head and tail", lines: []string{`printf '1\n2\n3\n4\n5\n' > n; head -2 n; tail -n 2 n; tail -n +4 n; head -c 3 n; echo`},
			out: "1\n2\n4\n5\n4\n5\n1\n2\n"},
		{name: "wc", lines: []string{`printf 'a b\nc\n' > t; wc t; wc -l < t`}, out: "      2       3       6 t\n2\n"},
		{name: "grep options", files: map[string]string{"log": "Error one\nok\nerror two\n"},
			lines: []string{`grep -i error log; grep -ci error log; grep -n ok log; grep -vi error log; grep -q zzz log; echo $?`},
			out:   "Error one\nerror two\n2\n2:ok\nok\n1\n"},
		{name: "grep regex flavours", lines: []string{`echo 'aaa+b' | grep 'a+b'; echo aab | grep -E 'a+b'; echo ab | grep 'a\(b\|c\)'; echo a.b | grep -F .; echo foobar | grep -o 'o*b'`},
			out: "aaa+b\naab\nab\na.b\noob\n"},
		{name: "grep recursive", files: map[string]string{"d/a.txt": "foo\n", "d/s/b.txt": "foo bar\nno\n"},
			lines: []string{`grep -r foo d`}, out: "d/a.txt:foo\nd/s/b.txt:foo bar\n"},
		{name: "tee", lines: []string{`echo x | tee t1 t2 >/dev/null; cat t1 t2`}, out: "x\nx\n"},
		{name: "cat -n", lines: []string{`printf 'a\nb\n' | cat -n`}, out: "     1\ta\n     2\tb\n"},
	}
	runShellCases(t, cases)
}

// shellCase is one table entry: files to create, lines to run and what the
// last line must give.
type shellCase struct {
	name   string
	files  map[string]string
	lines  []string
	out    string
	err    string // substring of standard error; "" means none at all
	status int
	setup  string // JavaScript run in the VM before the lines
}

func runShellCases(t *testing.T, cases []shellCase) {
	t.Helper()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vm, dir := newTerminalShellVM(t)
			writeTree(t, dir, tc.files)
			if tc.setup != "" {
				if _, err := vm.Run(tc.setup); err != nil {
					t.Fatalf("setup: %v", err)
				}
			}
			r := runShell(t, vm, tc.lines...)
			if r.Out != tc.out {
				t.Errorf("stdout = %q, want %q", r.Out, tc.out)
			}
			if tc.err == "" && r.Err != "" {
				t.Errorf("unexpected stderr %q", r.Err)
			}
			if tc.err != "" && !strings.Contains(r.Err, tc.err) {
				t.Errorf("stderr = %q, want it to contain %q", r.Err, tc.err)
			}
			if r.Status != tc.status {
				t.Errorf("status = %d, want %d", r.Status, tc.status)
			}
		})
	}
}

// A line that is not finished yet is kept until the rest arrives.
func TestTerminalShellIncomplete(t *testing.T) {
	cases := [][]string{
		{"if true; then"},
		{"echo 'abc"},
		{"for i in 1 2"},
		{"cat <<EOF", "line"},
		{"echo $(echo"},
		{"f() {"},
		{"echo a \\"},
	}
	for _, lines := range cases {
		vm, _ := newTerminalShellVM(t)
		if r := runShell(t, vm, lines...); !r.Incomplete {
			t.Errorf("%q: want an incomplete result, got %+v", lines, r)
		}
		if _, err := vm.Run(`__sh.cancelPending()`); err != nil {
			t.Fatal(err)
		}
		if r := runShell(t, vm, "echo fresh"); r.Out != "fresh\n" {
			t.Errorf("%q: after cancelPending got %+v", lines, r)
		}
	}
}

func TestTerminalShellExit(t *testing.T) {
	vm, _ := newTerminalShellVM(t)
	r := runShell(t, vm, "exit 3")
	if !r.Exit || r.Status != 3 {
		t.Errorf("exit 3 = %+v, want exit with status 3", r)
	}
	r = runShell(t, vm, "f() { exit 5; }; f; echo never")
	if !r.Exit || r.Status != 5 || r.Out != "" {
		t.Errorf("exit in a function = %+v", r)
	}
}

// Endless loops stop when the interrupt hook says so.
func TestTerminalShellInterrupt(t *testing.T) {
	for _, line := range []string{
		"while true; do :; done; echo after",
		"for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 1; done",
		"f() { f; }; while :; do echo x > /dev/null; done",
	} {
		vm, _ := newTerminalShellVM(t)
		if _, err := vm.Run(`__stopAfter = 5`); err != nil {
			t.Fatal(err)
		}
		r := runShell(t, vm, line)
		if !r.Interrupted || r.Status != 130 || r.Out != "" {
			t.Errorf("%q = %+v, want interrupted with status 130", line, r)
		}
	}
}

func TestTerminalShellSleepAndClear(t *testing.T) {
	vm, _ := newTerminalShellVM(t)
	if r := runShell(t, vm, "sleep 0.3; clear"); r.Status != 0 || r.Err != "" {
		t.Fatalf("sleep = %+v", r)
	}
	v, _ := vm.Run(`__sleptMs >= 300 && __cleared === 1`)
	if ok, _ := v.ToBoolean(); !ok {
		t.Errorf("sleep and clear hooks were not used")
	}
}

func TestTerminalShellLongListing(t *testing.T) {
	vm, dir := newTerminalShellVM(t)
	writeTree(t, dir, map[string]string{"file.txt": "12345", "d/": ""})
	r := runShell(t, vm, "ls -l")
	lines := strings.Split(strings.TrimSuffix(r.Out, "\n"), "\n")
	if len(lines) != 2 {
		t.Fatalf("ls -l = %q", r.Out)
	}
	if !strings.HasPrefix(lines[0], "drwxr-xr-x alice") || !strings.HasSuffix(lines[0], " d/") {
		t.Errorf("directory line = %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "-rw-r--r-- alice") || !strings.Contains(lines[1], " 5 ") || !strings.HasSuffix(lines[1], " file.txt") {
		t.Errorf("file line = %q", lines[1])
	}
}

func TestTerminalShellComplete(t *testing.T) {
	vm, dir := newTerminalShellVM(t)
	writeTree(t, dir, map[string]string{"alpha.txt": "", "album/": "", ".secret": ""})
	cases := []struct {
		line string
		want string
	}{
		{"ec", "echo"},
		{"ls | gr", "grep,groups"},
		{"cat al", "album/,alpha.txt"},
		{"cat album", "album/"},
		{"cat .s", ".secret"}, // hidden names only when the word starts with "."
		{"echo $HO", "$HOME,$HOSTNAME"},
		{"X=1 wh", "which,whoami"},
	}
	for _, tc := range cases {
		vm.Set("__line", tc.line)
		v, err := vm.Run(`__sh.complete(__line).candidates.join(",")`)
		if err != nil {
			t.Fatal(err)
		}
		if got, _ := v.ToString(); got != tc.want {
			t.Errorf("complete(%q) = %q, want %q", tc.line, got, tc.want)
		}
	}
}
