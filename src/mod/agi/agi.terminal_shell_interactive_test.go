package agi

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The terminal side of the shell (web/Terminal/backend/shell): colours and
// columns on an xterm.js terminal, commands reading the keyboard, and the
// full-screen apps of interactive.js.  The terminal is faked through the
// shell's hooks, as session.agi wires them.

const esc = "\x1b"

// termSetup makes standard output a colour terminal of cols x 10 that can
// read lines (answers, in order; null is Ctrl+D) and run apps.
func termSetup(cols string, answers string) string {
	return `var __tty = true, __asked = [], __answers = ` + answers + `;
		__sh.hooks.terminal = function () { return {cols: ` + cols + `, rows: 10, color: true, input: true, apps: true}; };
		__sh.hooks.readLine = function (o) { __asked.push(o); return __answers.length ? __answers.shift() : null; };`
}

func paintText(code, s string) string { return esc + "[" + code + "m" + s + esc + "[0m" }

func TestTerminalShellColorsAndColumns(t *testing.T) {
	files := map[string]string{"a.txt": "", "b.zip": "", "dir/": ""}
	plainTerm := `var __tty = true; __sh.hooks.terminal = function () { return {cols: 12, rows: 10, color: false}; };`
	runShellCases(t, []shellCase{
		{name: "ls colours in one row", files: files, setup: termSetup("20", "[]"), lines: []string{"ls"},
			out: "a.txt  " + paintText("01;31", "b.zip") + "  " + paintText("01;34", "dir") + "\n"},
		{name: "ls columns fill top to bottom", files: files, setup: plainTerm, lines: []string{"ls"},
			out: "a.txt  dir/\nb.zip\n"},
		{name: "ls --color=never keeps the slash", files: files, setup: termSetup("20", "[]"), lines: []string{"ls --color=never"},
			out: "a.txt  b.zip  dir/\n"},
		{name: "ls -1 one per line", files: files, setup: termSetup("20", "[]"), lines: []string{"ls -1 --color=never"},
			out: "a.txt\nb.zip\ndir/\n"},
		{name: "ls in a pipe has no colour", files: files, setup: termSetup("20", "[]"), lines: []string{"ls | cat"},
			out: "a.txt\nb.zip\ndir\n"},
		{name: "ls --color=always in a pipe", files: files, setup: termSetup("20", "[]"), lines: []string{"ls --color=always b.zip | cat"},
			out: paintText("01;31", "b.zip") + "\n"},
		{name: "ls bad --color", files: files, lines: []string{"ls --color=sometimes"}, err: "invalid argument", status: 2},
		{name: "ls -l colours the name only", files: map[string]string{"x.png": "12"}, setup: termSetup("40", "[]"),
			lines: []string{"ls -l | cut -c 1-11; ls -l --color=always | grep -c '" + esc + "\\[01;35mx.png'"}, out: "-rw-r--r-- \n1\n"},
		{name: "wide names count two columns", files: map[string]string{"ab": "", "漢字": "", "cd": ""}, setup: strings.Replace(plainTerm, "cols: 12", "cols: 11", 1),
			lines: []string{"ls"}, out: "ab  漢字\ncd\n"},
		{name: "grep marks matches", setup: termSetup("40", "[]"), lines: []string{"echo 'foo bar foo' | grep foo"},
			out: paintText("01;31", "foo") + " bar " + paintText("01;31", "foo") + "\n"},
		{name: "grep names and numbers", files: map[string]string{"f": "x\nhit\n"}, setup: termSetup("40", "[]"), lines: []string{"grep -Hn hit f"},
			out: paintText("35", "f") + paintText("36", ":") + paintText("32", "2") + paintText("36", ":") + paintText("01;31", "hit") + "\n"},
		{name: "grep -v is not marked", setup: termSetup("40", "[]"), lines: []string{"printf 'a\\nb\\n' | grep -v a"}, out: "b\n"},
		{name: "grep into a pipe is plain", setup: termSetup("40", "[]"), lines: []string{"echo foo | grep foo | cat"}, out: "foo\n"},
		{name: "grep on a plain terminal", setup: plainTerm, lines: []string{"echo foo | grep foo"}, out: "foo\n"},
	})
}

func TestTerminalShellKeyboard(t *testing.T) {
	runShellCases(t, []shellCase{
		{name: "cat reads lines until Ctrl+D", setup: termSetup("80", `["one", "two", null]`), lines: []string{"cat"}, out: "one\ntwo\n"},
		{name: "wc counts typed lines", setup: termSetup("80", `["a b", "c"]`), lines: []string{"wc -lw"}, out: "      2       3\n"},
		{name: "read -s -p asks with the prompt hidden", setup: termSetup("80", `["hunter2"]`),
			lines: []string{`read -s -p "Password: " pw; echo "[$pw]"`}, out: "[hunter2]\n"},
		{name: "the prompt reaches the terminal", setup: termSetup("80", `["x"]`) + `__sh.hooks.readLine = function (o) { return o.prompt + (o.secret ? "S" : "-"); };`,
			lines: []string{`read -rsp "Pin: " a; echo "$a"`, `read -p "Name? " b; echo "$b"`}, out: "Pin: S\nName? -\n"},
		{name: "read after Ctrl+D fails", setup: termSetup("80", `[null]`), lines: []string{`read a; echo $?`}, out: "1\n"},
		{name: "pipes still feed the next command", setup: termSetup("80", `["never"]`), lines: []string{"echo piped | cat"}, out: "piped\n"},
		{name: "keyboard is empty without a terminal", lines: []string{"cat; echo done"}, out: "done\n"},
		{name: "Ctrl+C at the prompt stops the line",
			setup: termSetup("80", "[]") + `__sh.hooks.readLine = function () { __stopAfter = 0; return null; };`,
			lines: []string{"cat; echo not here"}, out: "", status: 130},
	})
}

func TestTerminalShellPrintfEscapes(t *testing.T) {
	runShellCases(t, []shellCase{
		{name: "octal without a zero", lines: []string{`printf '\101\102\n'`}, out: "AB\n"},
		{name: "octal with a zero", lines: []string{`printf '\0101\n'`}, out: "A\n"},
		{name: "unicode", lines: []string{`printf '\` + `u6f22\` + `U00020000|\n'`}, out: "漢\U00020000|\n"},
		{name: "invalid code point", lines: []string{`printf '\` + `U00110000|'`}, out: "�|"},
		{name: "echo -e unicode", lines: []string{`echo -e 'x\` + `u00e9'`}, out: "xé\n"},
	})
}

func TestTerminalShellTput(t *testing.T) {
	runShellCases(t, []shellCase{
		{name: "cols", setup: termSetup("97", "[]"), lines: []string{"tput cols; tput lines; tput colors"}, out: "97\n10\n256\n"},
		{name: "inside command substitution", setup: termSetup("97", "[]"), lines: []string{`echo "$(tput cols) $(tput bold)x$(tput sgr0)"`},
			out: "97 " + esc + "[1mx" + esc + "[0m\n"},
		{name: "setaf", setup: termSetup("80", "[]"), lines: []string{"tput setaf 1; tput setaf 9; tput setab 200; tput cup 2 3"},
			out: esc + "[31m" + esc + "[91m" + esc + "[48;5;200m" + esc + "[3;4H"},
		{name: "no terminal", lines: []string{"tput cols; tput bold; echo $?"}, out: "80\n1\n"},
		{name: "unknown", setup: termSetup("80", "[]"), lines: []string{"tput frobnicate"}, err: "unknown terminfo capability", status: 4},
		{name: "COLUMNS", setup: termSetup("80", "[]"), lines: []string{"tput setaf x"}, err: "needs a number", status: 2},
	})
}

// fakeApp records the app started and runs script(handler) as the app.
func fakeApp(script string) string {
	return `var __app = null;
		__sh.hooks.runApp = function (app, payload, handler) {
			__app = {app: app, payload: payload, answers: []};
			var ask = function (req) { var r = handler(req); __app.answers.push(r); return r; };
			` + script + `
		};`
}

func TestTerminalShellApps(t *testing.T) {
	cases := []struct {
		name   string
		files  map[string]string
		setup  string
		line   string
		out    string
		err    string
		status int
		check  string // JavaScript returning "" when the app saw what it should
		disk   map[string]string
	}{
		{
			name: "nano opens files with options", files: map[string]string{"a.txt": "hello\n"},
			setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line:  "nano -l +3,2 a.txt new.txt",
			check: `var p = __app.payload;
				return __app.app !== "nano" ? "app " + __app.app :
				!p.options.lineNumbers ? "no -l" :
				p.files.length !== 2 ? "files " + p.files.length :
				p.files[0].name !== "a.txt" || p.files[0].line !== 3 || p.files[0].col !== 2 ? "file 0 " + JSON.stringify(p.files[0]) :
				p.files[1].line !== 0 ? "+3 applies to the next file only" : ""`,
		},
		{
			name: "nano reads and writes through filelib", files: map[string]string{"a.txt": "hello\n", "sub/": ""},
			setup: termSetup("80", "[]") + fakeApp(`
				var r = ask({op: "read", name: "a.txt"});
				ask({op: "write", name: "sub/b.txt", content: r.content + "more\n"});
				ask({op: "write", name: "sub/b.txt", content: "end\n", mode: "append"});
				ask({op: "write", name: "sub/b.txt", content: "top\n", mode: "prepend"});
				ask({op: "read", name: "missing.txt"});
				ask({op: "stat", name: "sub"});
				ask({op: "write", name: "nodir/c.txt", content: "x"});
				ask({op: "read", name: "sub"});
				return 0;`),
			line: "nano a.txt",
			disk: map[string]string{"sub/b.txt": "top\nhello\nmore\nend\n"},
			check: `var a = __app.answers;
				return a[0].content !== "hello\n" || !a[0].exists ? "read " + JSON.stringify(a[0]) :
				!a[1].ok || !a[2].ok || !a[3].ok ? "writes " + JSON.stringify(a.slice(1, 4)) :
				!a[4].ok || a[4].exists || a[4].content !== "" ? "missing " + JSON.stringify(a[4]) :
				!a[5].isDir || !a[5].exists ? "stat " + JSON.stringify(a[5]) :
				a[6].ok || a[6].error.indexOf("No such directory") < 0 ? "nodir " + JSON.stringify(a[6]) :
				a[7].ok || a[7].error.indexOf("is a directory") < 0 ? "dir " + JSON.stringify(a[7]) : ""`,
		},
		{
			name: "nano -v refuses to write", files: map[string]string{"a.txt": "x"},
			setup: termSetup("80", "[]") + fakeApp(`ask({op: "write", name: "a.txt", content: "y"}); return 0;`),
			line:  "nano -v a.txt",
			disk:  map[string]string{"a.txt": "x"},
			check: `return __app.answers[0].ok ? "wrote" : ""`,
		},
		{
			name: "the app's exit status", setup: termSetup("80", "[]") + fakeApp(`return 3;`),
			line: "nano; echo $?", out: "3\n",
		},
		{
			name: "nano on a folder", files: map[string]string{"d/": ""}, setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line: "nano d", err: "is a directory", status: 1,
		},
		{
			name: "nano without a terminal", line: "nano a.txt", err: "nano needs the terminal", status: 1,
		},
		{
			name: "nano with output redirected", setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line: "nano a.txt > x", err: "nano needs the terminal", status: 1,
		},
		{
			name: "less pages files and piped text", files: map[string]string{"a.txt": "A\n"},
			setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line:  "echo piped | less -NS +5 - a.txt",
			check: `var p = __app.payload;
				return __app.app !== "pager" ? "app " + __app.app :
				!p.options.lineNumbers || !p.options.chop || p.options.start !== 5 || p.options.more ? "options " + JSON.stringify(p.options) :
				p.files.length !== 2 || p.files[0].content !== "piped\n" || p.files[1].name !== "a.txt" ? "files " + JSON.stringify(p.files) : ""`,
		},
		{
			name: "more quits at the end", files: map[string]string{"a.txt": "A\n"},
			setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line:  "more a.txt",
			check: `var o = __app.payload.options; return !o.more || !o.quitAtEnd || !o.quitIfOneScreen ? JSON.stringify(o) : ""`,
		},
		{
			name: "less without a terminal is cat", files: map[string]string{"a.txt": "A\n", "b.txt": "B\n"},
			line: "less a.txt b.txt; echo x | more", out: "A\nB\nx\n",
		},
		{
			name: "less into a pipe is cat", files: map[string]string{"a.txt": "A\n"}, setup: termSetup("80", "[]") + fakeApp(`return 9;`),
			line: "less a.txt | cat", out: "A\n",
		},
		{
			name: "less skips missing files", files: map[string]string{"a.txt": "A\n"}, setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line: "less nope a.txt", err: "nope: No such file", status: 1,
			check: `return __app.payload.files.length !== 1 ? "files" : ""`,
		},
		{
			name: "less with no input", setup: termSetup("80", "[]") + fakeApp(`return 0;`),
			line: "less", err: "missing filename", status: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vm, dir := newTerminalShellVM(t)
			writeTree(t, dir, tc.files)
			if tc.setup != "" {
				if _, err := vm.Run(tc.setup); err != nil {
					t.Fatalf("setup: %v", err)
				}
			}
			r := runShell(t, vm, tc.line)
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
			if tc.check != "" {
				v, err := vm.Run("(function () { " + tc.check + " })()")
				if err != nil {
					t.Fatalf("check: %v", err)
				}
				if s, _ := v.ToString(); s != "" {
					t.Errorf("app saw the wrong thing: %s", s)
				}
			}
			for name, want := range tc.disk {
				got, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
				if err != nil {
					t.Fatalf("reading %s: %v", name, err)
				}
				if string(got) != want {
					t.Errorf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// open hands files and folders to the desktop through hooks.open, which
// answers "" or why it did not work
func TestTerminalShellOpen(t *testing.T) {
	const desktop = `__sh.hooks.open = function (path) {
		if (/blocked/.test(path)) return "blocked";
		if (/other/.test(path)) return "some reason";
		__sh.vars.OPENED = (__sh.vars.OPENED || "") + "<" + path + ">";
		return "";
	};`
	files := map[string]string{"a b.mp3": "", "-x.txt": "", "dir/c.png": "", "blocked.txt": "", "other.txt": ""}
	many := map[string]string{}
	for i := 0; i < 21; i++ {
		many[fmt.Sprintf("%02d.txt", i)] = ""
	}
	runShellCases(t, []shellCase{
		{name: "files and folders", files: files, setup: desktop,
			lines: []string{`open "a b.mp3" dir dir/c.png -- -x.txt; echo $? "$OPENED"`},
			out:   "0 <test:/a b.mp3><test:/dir/><test:/dir/c.png><test:/-x.txt>\n"},
		{name: "missing files do not stop the others", files: files, setup: desktop,
			lines: []string{`open nope.mp3 dir; echo $? "$OPENED"`}, out: "1 <test:/dir/>\n", err: "open: nope.mp3: No such file or directory\n"},
		{name: "what the browser refused", files: files, setup: desktop,
			lines: []string{`open blocked.txt`}, err: "open: blocked.txt: the browser blocked the new window", status: 1},
		{name: "another reason", files: files, setup: desktop,
			lines: []string{`open other.txt`}, err: "open: other.txt: some reason\n", status: 1},
		{name: "no file", setup: desktop, lines: []string{`open`}, err: "open: missing file operand", status: 1},
		{name: "too many windows", files: many, setup: desktop,
			lines: []string{`open *; echo "$? [$OPENED]"`}, out: "1 []\n", err: "at most 20"},
		{name: "without a desktop", files: files,
			lines: []string{`open dir`}, err: "open: there is no desktop here", status: 1},
	})
}
