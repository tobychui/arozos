package agi

import (
	"strings"
	"testing"
)

// File tree applets of the Terminal shell (web/Terminal/backend/shell/files.js).
func TestTerminalShellFiles(t *testing.T) {
	tree := map[string]string{"d/a.txt": "x", "d/sub/b.log": "yy", "d/.h": "", "top.txt": "12345"}
	small := map[string]string{"t/a/x.txt": "", "t/b.txt": "", "t/.hid": ""}
	runShellCases(t, []shellCase{
		{name: "find all", files: tree, lines: []string{`find d`}, out: "d\nd/.h\nd/a.txt\nd/sub\nd/sub/b.log\n"},
		{name: "find -name", files: tree, lines: []string{`find d -name '*.txt'`}, out: "d/a.txt\n"},
		{name: "find -type d", files: tree, lines: []string{`find . -type d`}, out: ".\n./d\n./d/sub\n"},
		{name: "find -o", files: tree, lines: []string{`find d -type f -name '*.log' -o -name '*.txt'`}, out: "d/a.txt\nd/sub/b.log\n"},
		{name: "find !", files: tree, lines: []string{`find d ! -name '*.txt' -type f`}, out: "d/.h\nd/sub/b.log\n"},
		{name: "find parentheses", files: tree, lines: []string{`find d -type f \( -name '*.log' -o -name '.*' \)`}, out: "d/.h\nd/sub/b.log\n"},
		{name: "find depth limits", files: tree, lines: []string{`find d -maxdepth 1; find d -mindepth 2`}, out: "d\nd/.h\nd/a.txt\nd/sub\nd/sub/b.log\n"},
		{name: "find -size", files: tree, lines: []string{`find . -size +3c -type f`}, out: "./top.txt\n"},
		{name: "find -empty", files: tree, lines: []string{`find . -empty`}, out: "./d/.h\n"},
		{name: "find -mtime", files: tree, lines: []string{`find d -mtime -1 -name a.txt; find d -mtime +1`}, out: "d/a.txt\n"},
		{name: "find -prune", files: tree, lines: []string{`find d -name sub -prune -o -print`}, out: "d\nd/.h\nd/a.txt\n"},
		{name: "find -exec", files: tree, lines: []string{`find d -name '*.txt' -exec cat {} \;; echo; find d -type f -exec echo {} +`},
			out: "x\nd/.h d/a.txt d/sub/b.log\n"},
		{name: "find -delete", files: tree, lines: []string{`find d -name '*.log' -delete; find d`}, out: "d\nd/.h\nd/a.txt\nd/sub\n"},
		{name: "find -delete tree", files: tree, lines: []string{`find d -delete; ls`}, out: "top.txt\n"},
		{name: "find -depth", files: tree, lines: []string{`find d -depth`}, out: "d/.h\nd/a.txt\nd/sub/b.log\nd/sub\nd\n"},
		{name: "find missing", lines: []string{`find nope`}, err: "No such file", status: 1},
		{name: "find bad predicate", lines: []string{`find . -bogus`}, err: "unknown predicate", status: 1},

		{name: "du", files: tree, lines: []string{`du -b d`}, out: "2\td/sub\n3\td\n"},
		{name: "du -a", files: tree, lines: []string{`du -ab d`}, out: "0\td/.h\n1\td/a.txt\n2\td/sub/b.log\n2\td/sub\n3\td\n"},
		{name: "du -s -c", files: tree, lines: []string{`du -sbc d top.txt; du -s d`}, out: "3\td\n5\ttop.txt\n8\ttotal\n1\td\n"},

		{name: "stat -c", files: tree, lines: []string{`stat -c '%n %s %F' top.txt d`}, out: "top.txt 5 regular file\nd 0 directory\n"},
		{name: "stat missing", lines: []string{`stat nope`}, err: "cannot stat", status: 1},

		{name: "tree", files: small, lines: []string{`tree t`}, out: "t\n├── a\n│   └── x.txt\n└── b.txt\n\n1 directory, 2 files\n"},
		{name: "tree -a", files: small, lines: []string{`tree -a t`}, out: "t\n├── .hid\n├── a\n│   └── x.txt\n└── b.txt\n\n1 directory, 3 files\n"},
		{name: "tree -d -L", files: small, lines: []string{`tree -d t; tree -L 1 t`}, out: "t\n└── a\n\n1 directory\nt\n├── a\n└── b.txt\n\n1 directory, 1 file\n"},

		{name: "df without data", lines: []string{`df`}, err: "no disk information", status: 1},
	})
}

// Applets that hand the work to the filelib calls made for them: rename,
// copy, readRange, appendFile, setMtime, sha256 and hidden readdir.
func TestTerminalShellServerFileOps(t *testing.T) {
	runShellCases(t, []shellCase{
		// seq 3000 is about 14 KB, so head and tail read it in several chunks
		{name: "head and tail of a big file",
			lines: []string{`seq 3000 > big; head -n 2 big; tail -n 2 big; head -n 1200 big | tail -n 1; tail -n 2000 big | head -n 1; tail -c 5 big; head -c 4 big; echo`},
			out:   "1\n2\n2999\n3000\n1200\n1001\n3000\n1\n2\n\n"},
		{name: "head and tail without a final newline", lines: []string{`printf 'a\nb\nc' > f; tail -n 2 f; echo; head -n 5 f; echo; tail -n 0 f; head -n 0 f`},
			out: "b\nc\na\nb\nc\n"},
		{name: "head and tail of several lines in one chunk", lines: []string{"printf 'h\u00e9llo\\nw\u00f6rld\\n' > u; tail -n 1 u; head -n 1 u"},
			out: "w\u00f6rld\nh\u00e9llo\n"},
		// a two byte character split by the 4096 byte chunk border, from either end
		{name: "chunk borders inside a character",
			files: map[string]string{"h": strings.Repeat("a", 4095) + "é\nnext\n", "t": "first\né" + strings.Repeat("b", 4094) + "\n"},
			lines: []string{"head -n 1 h | wc -c; head -n 1 h | grep -c 'aé$'; tail -n 1 t | wc -c; tail -n 1 t | grep -c '^éb'"},
			out:   "4098\n1\n4097\n1\n"},
		{name: "head -c and tail -c edges", lines: []string{`printf 'abcdef' > f; head -c -2 f; echo; tail -c 0 f; tail -c 100 f; echo`},
			out: "abcd\nabcdef\n"},
		{name: "head and tail of missing files", lines: []string{`head nope; tail nope`}, err: "nope: No such file or directory", status: 1},
		{name: "touch dates", lines: []string{`touch -d @1700000000 f; date -r f +%s; touch -r f g; date -r g +%s; touch -t 202401021530.45 h; date -r h '+%Y-%m-%d %H:%M:%S'`},
			out: "1700000000\n1700000000\n2024-01-02 15:30:45\n"},
		{name: "touch an existing file", files: map[string]string{"old": "keep"},
			lines: []string{`touch -d @1500000000 old; date -r old +%s; cat old`}, out: "1500000000\nkeep"},
		{name: "touch bad date", lines: []string{`touch -t 99 f`}, err: "invalid date format", status: 1},
		{name: "append with tee -a and >>", lines: []string{`echo a > f; echo b | tee -a f >/dev/null; echo c >> f; cat f`}, out: "a\nb\nc\n"},
		{name: "xxd and hexdump read only the range", lines: []string{`printf 'abcdefgh' > f; xxd -p -s 2 -l 3 f; xxd -p -s -2 f; xxd -p -l 0 f; hexdump -n 1 -s 7 f`},
			out: "636465\n6768\n00000007  68                                                |h|\n00000008\n"},
		{name: "sha256sum of a file", files: map[string]string{"f": "abc"},
			lines: []string{`sha256sum f`}, out: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  f\n"},
		{name: "mv replaces a file", lines: []string{`echo 1 > a; echo 2 > b; mv a b; cat b; ls`}, out: "1\nb\n"},
		{name: "mv onto folders", lines: []string{`mkdir -p d e/d g/d; touch d/in g/d/x; mv d e; ls e e/d; mkdir d; mv d g; echo $?`},
			out: "e:\nd\n\ne/d:\nin\n1\n", err: "Directory not empty"},
		{name: "mv -n keeps the target", lines: []string{`echo 1 > a; echo 2 > b; mv -n a b; cat a b`}, out: "1\n2\n"},
		{name: "cp -p keeps the time", lines: []string{`touch -d @1600000000 f; cp -p f g; date -r g +%s`}, out: "1600000000\n"},
		{name: "cp merges into a folder", files: map[string]string{"s/a": "new", "t/s/a": "old", "t/s/b": "b"},
			lines: []string{`cp -r s t; cat t/s/a t/s/b`}, out: "newb"},
		{name: "rmdir sees hidden files", lines: []string{`mkdir d; touch d/.h; rmdir d; echo $?`}, out: "1\n", err: "Directory not empty"},
	})
}
