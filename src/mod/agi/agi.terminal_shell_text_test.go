package agi

import "testing"

// Text applets of the Terminal shell (web/Terminal/backend/shell/text.js).
func TestTerminalShellText(t *testing.T) {
	abc := map[string]string{"a.txt": "a\nb\nc\n", "b.txt": "a\nB\nc\n", "e.txt": "", "x.txt": "a", "y.txt": "a\n"}
	runShellCases(t, []shellCase{
		// sed
		{name: "sed s///g", lines: []string{`printf 'hello world\nfoo\n' | sed 's/o/0/g'`}, out: "hell0 w0rld\nf00\n"},
		{name: "sed -n range p", lines: []string{`printf 'a\nb\nc\nd\n' | sed -n '2,3p'`}, out: "b\nc\n"},
		{name: "sed d", lines: []string{`printf 'a\nb\nc\n' | sed '2d'; printf 'a\nb\nc\n' | sed '$d'`}, out: "a\nc\na\nb\n"},
		{name: "sed address regex", lines: []string{`printf 'x1\ny2\nx3\n' | sed '/^x/s/[0-9]/N/'`}, out: "xN\ny2\nxN\n"},
		{name: "sed -E groups", lines: []string{`printf 'one two\n' | sed -E 's/([a-z]+) ([a-z]+)/\2 \1/'`}, out: "two one\n"},
		{name: "sed basic groups", lines: []string{`echo 2024-01-05 | sed 's/\([0-9]*\)-\([0-9]*\)-\([0-9]*\)/\3.\2.\1/'`}, out: "05.01.2024\n"},
		{name: "sed ampersand", lines: []string{`echo abc | sed 's/b/[&]/; s/c/\&/'`}, out: "a[b]&\n"},
		{name: "sed join lines", lines: []string{`printf 'a\nb\nc\n' | sed ':a;N;$!ba;s/\n/,/g'`}, out: "a,b,c\n"},
		{name: "sed insert append change", lines: []string{`printf 'a\nb\nc\n' | sed '1i top' | sed '$a end' | sed '3c changed'`}, out: "top\na\nchanged\nc\nend\n"},
		{name: "sed y", lines: []string{`echo hello | sed 'y/abcdefghij/ABCDEFGHIJ/'`}, out: "HEllo\n"},
		{name: "sed = and q", lines: []string{`printf 'a\nb\nc\n' | sed -n '$='; printf 'a\nb\nc\n' | sed 2q`}, out: "3\na\nb\n"},
		{name: "sed nth match", lines: []string{`echo aaa | sed 's/a/b/2'; echo aaaa | sed 's/a/b/2g'`}, out: "aba\nabbb\n"},
		{name: "sed several -e", lines: []string{`echo 'a b' | sed -e 's/a/x/' -e 's/b/y/'`}, out: "x y\n"},
		{name: "sed -i", lines: []string{`printf 'one\ntwo\n' > s.txt; sed -i 's/one/1/' s.txt; cat s.txt`}, out: "1\ntwo\n"},
		{name: "sed keeps a missing newline", lines: []string{`printf 'no newline' | sed 's/no/yes/'`}, out: "yes newline"},
		{name: "sed regex range", lines: []string{`printf 'a\nSTART\nb\nEND\nc\n' | sed -n '/START/,/END/p'`}, out: "START\nb\nEND\n"},
		{name: "sed hold space", lines: []string{`printf '1\n2\n3\n' | sed -n '1!G;h;$p'`}, out: "3\n2\n1\n"},
		{name: "sed bad command", lines: []string{`echo a | sed k`}, err: "unknown command", status: 1},

		// sort and uniq
		{name: "sort", lines: []string{`printf 'b\nc\na\n' | sort`}, out: "a\nb\nc\n"},
		{name: "sort -n -r", lines: []string{`printf '10\n9\n100\n' | sort -n; printf '10\n9\n100\n' | sort -rn`}, out: "9\n10\n100\n100\n10\n9\n"},
		{name: "sort -k", lines: []string{`printf 'b 2\na 3\nc 1\n' | sort -k2n; printf 'x,3\ny,1\nz,2\n' | sort -t, -k2`},
			out: "c 1\nb 2\na 3\ny,1\nz,2\nx,3\n"},
		{name: "sort -u -f", lines: []string{`printf 'a\nb\na\n' | sort -u; printf 'B\na\nC\n' | sort -f`}, out: "a\nb\na\nB\nC\n"},
		{name: "sort -h -V", lines: []string{`printf '1K\n2M\n512\n' | sort -h; printf 'v1.10\nv1.9\nv1.2\n' | sort -V`},
			out: "512\n1K\n2M\nv1.2\nv1.9\nv1.10\n"},
		{name: "sort -c", lines: []string{`printf 'b\na\n' | sort -c`}, err: "disorder", status: 1},
		{name: "sort -o", lines: []string{`printf 'b\na\n' > s.txt; sort -o s.txt s.txt; cat s.txt`}, out: "a\nb\n"},
		{name: "uniq", lines: []string{`printf 'a\na\nb\na\n' | uniq; printf 'a\na\nb\n' | uniq -c`}, out: "a\nb\na\n      2 a\n      1 b\n"},
		{name: "uniq -d -u", lines: []string{`printf 'a\na\nb\n' | uniq -d; printf 'a\na\nb\n' | uniq -u`}, out: "a\nb\n"},
		{name: "word count idiom", lines: []string{`printf 'x\ny\nx\nx\n' | sort | uniq -c | sort -rn | head -1`}, out: "      3 x\n"},

		// cut, tr, nl, rev, seq, paste
		{name: "cut -f", lines: []string{`echo a:b:c:d | cut -d: -f2,4; echo a:b:c:d | cut -d: -f2-; printf 'a\tb\n' | cut -f2`}, out: "b:d\nb:c:d\nb\n"},
		{name: "cut -c and -s", lines: []string{`echo hello | cut -c2-4; printf 'x\ny:z\n' | cut -s -d: -f1`}, out: "ell\ny\n"},
		{name: "tr", lines: []string{`echo hello | tr a-z A-Z; echo hello | tr -d l; echo aabbcc | tr -s a-c`}, out: "HELLO\nheo\nabc\n"},
		{name: "tr classes and -c", lines: []string{`echo a1b2 | tr -cd '0-9'; echo; echo 'Hi There' | tr '[:upper:]' '[:lower:]'; echo 'a b' | tr ' ' '\n'`},
			out: "12\nhi there\na\nb\n"},
		{name: "nl", lines: []string{`printf 'a\nb\n' | nl -w2`}, out: " 1\ta\n 2\tb\n"},
		{name: "rev", lines: []string{`echo abc | rev`}, out: "cba\n"},
		{name: "seq", lines: []string{`seq 3; seq 2 2 6; seq -s, 3; seq -w 8 10; seq 3 -1 2; seq 0.5 0.5 1.5`},
			out: "1\n2\n3\n2\n4\n6\n1,2,3\n08\n09\n10\n3\n2\n0.5\n1.0\n1.5\n"},
		{name: "paste", files: map[string]string{"p1": "a\nb\n", "p2": "1\n2\n"}, lines: []string{`paste p1 p2; paste -s -d, p1`}, out: "a\t1\nb\t2\na,b\n"},

		// xargs
		{name: "xargs", lines: []string{`printf 'a\nb\nc\n' | xargs echo; printf 'a\nb\n' | xargs -n1 echo x`}, out: "a b c\nx a\nx b\n"},
		{name: "xargs -I", lines: []string{`printf 'x\ny\n' | xargs -I{} echo item-{}`}, out: "item-x\nitem-y\n"},
		{name: "xargs touch", lines: []string{`echo f1 f2 | xargs touch; ls`}, out: "f1\nf2\n"},
		{name: "xargs -r", lines: []string{`printf '' | xargs -r echo hi; printf '' | xargs echo hi`}, out: "hi\n"},
		{name: "xargs not found", lines: []string{`echo a | xargs nosuch`}, err: "command not found", status: 127},

		// diff, cmp
		{name: "diff", files: abc, lines: []string{`diff a.txt b.txt`}, out: "--- a.txt\n+++ b.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n", status: 1},
		{name: "diff same", files: abc, lines: []string{`diff a.txt a.txt`}, out: ""},
		{name: "diff -q", files: abc, lines: []string{`diff -q a.txt b.txt`}, out: "Files a.txt and b.txt differ\n", status: 1},
		{name: "diff -i", files: abc, lines: []string{`diff -i a.txt b.txt`}, out: ""},
		{name: "diff from empty", files: abc, lines: []string{`diff e.txt a.txt`}, out: "--- e.txt\n+++ a.txt\n@@ -0,0 +1,3 @@\n+a\n+b\n+c\n", status: 1},
		{name: "diff missing newline", files: abc, lines: []string{`diff x.txt y.txt`},
			out: "--- x.txt\n+++ y.txt\n@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n", status: 1},
		{name: "diff hunks", files: map[string]string{"l": "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n", "r": "1\nX\n3\n4\n5\n6\n7\n8\n9\n10\nY\n12\n"},
			lines: []string{`diff -U1 l r`}, out: "--- l\n+++ r\n@@ -1,3 +1,3 @@\n 1\n-2\n+X\n 3\n@@ -10,3 +10,3 @@\n 10\n-11\n+Y\n 12\n", status: 1},
		{name: "cmp", files: abc, lines: []string{`cmp a.txt b.txt`}, out: "a.txt b.txt differ: byte 3, line 2\n", status: 1},
		{name: "cmp -s", files: abc, lines: []string{`cmp -s a.txt a.txt && echo same`}, out: "same\n"},

		// expr and names
		{name: "expr arithmetic", lines: []string{`expr 1 + 2; expr 7 \* 6; expr 10 / 3; expr 5 '>' 3`}, out: "3\n42\n3\n1\n"},
		{name: "expr strings", lines: []string{`expr length hello; expr substr hello 2 3; expr abc : 'a\(.\)'; expr index hello l`}, out: "5\nell\nb\n3\n"},
		{name: "expr false", lines: []string{`expr 0`}, out: "0\n", status: 1},
		{name: "basename", lines: []string{`basename user:/a/b.txt .txt; basename -a x/y z/w; basename dir/`}, out: "b\ny\nw\ndir\n"},
		{name: "dirname", lines: []string{`dirname user:/a/b.txt; dirname user:/a; dirname file; dirname /x/y`}, out: "user:/a\nuser:/\n.\n/x\n"},
		{name: "realpath", lines: []string{`mkdir -p d/e; cd d; realpath e ../d`}, out: "test:/d/e\ntest:/d\n"},
		{name: "realpath missing", lines: []string{`realpath nope/x`}, err: "No such file", status: 1},
		{name: "printenv", lines: []string{`export FOO=bar; printenv FOO; printenv NOPE`}, out: "bar\n", status: 1},

		// encodings and checksums
		{name: "base64", lines: []string{`echo hello | base64; echo aGVsbG8K | base64 -d; echo 測試 | base64`}, out: "aGVsbG8K\nhello\n5ris6KmmCg==\n"},
		{name: "base64 files", lines: []string{`printf 'hi' > h.txt; base64 h.txt; echo aGk= | base64 -d -o out.bin; cat out.bin`}, out: "aGk=\nhi"},
		{name: "xxd", lines: []string{`printf 'hello world, this is!' | xxd; printf 'hi' | xxd -p`},
			out: "00000000: 6865 6c6c 6f20 776f 726c 642c 2074 6869  hello world, thi\n00000010: 7320 6973 21                             s is!\n6869\n"},
		{name: "hexdump", lines: []string{`printf 'hello' | hexdump -C`},
			out: "00000000  68 65 6c 6c 6f                                    |hello|\n00000005\n"},
		{name: "md5sum", lines: []string{`printf 'abc' | md5sum; printf 'abc' > m.txt; md5sum m.txt; seq 100 | md5sum`},
			out: "900150983cd24fb0d6963f7d28e17f72  -\n900150983cd24fb0d6963f7d28e17f72  m.txt\nd632eba71107bf7bc3ec423eab256d78  -\n"},
		{name: "sha256sum", lines: []string{`printf 'abc' | sha256sum; printf '' | sha256sum; seq 100 | sha256sum`},
			out: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  -\n" +
				"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  -\n" +
				"93d4e5c77838e0aa5cb6647c385c810a7c2782bf769029e6c420052048ab22bb  -\n"},
		{name: "sum missing file", lines: []string{`md5sum nope`}, err: "No such file", status: 1},

		// help lists every applet by name and explains one on request
		{name: "help", lines: []string{`help | grep -c 'sqlite3'; help awk | head -1`}, out: "1\nusage: awk [-F SEP] [-v VAR=VALUE]... 'PROGRAM' | -f FILE [FILE]...\n"},
	})
}

// awk (web/Terminal/backend/shell/awk.js).
func TestTerminalShellAwk(t *testing.T) {
	two := map[string]string{"f1": "a\nb\n", "f2": "c\n"}
	runShellCases(t, []shellCase{
		{name: "fields", lines: []string{`printf 'a b c\nd e f\n' | awk '{print $2}'`}, out: "b\ne\n"},
		{name: "sum in END", lines: []string{`printf '1 2\n3 4\n' | awk '{s+=$1*$2} END {print s}'`}, out: "14\n"},
		{name: "-F and NR", lines: []string{`printf 'a:b\nc:d\n' | awk -F: '{print $2, NR}'`}, out: "b 1\nd 2\n"},
		{name: "printf", lines: []string{`awk 'BEGIN {printf "%5.2f|%-4s|%d|%c|%s\n", 3.14159, "ab", 42.9, 65, "x"}'`}, out: " 3.14|ab  |42|A|x\n"},
		{name: "arrays", lines: []string{`printf 'x 1\ny 2\nx 3\n' | awk '{c[$1]+=$2} END {for (k in c) print k, c[k]}' | sort`}, out: "x 4\ny 2\n"},
		{name: "pattern only", lines: []string{`printf 'l1\nl2\nl3\n' | awk 'NR==2'`}, out: "l2\n"},
		{name: "regex pattern", lines: []string{`printf 'apple\nbanana\ncherry\n' | awk '/an/ {print NR": "$0}'`}, out: "2: banana\n"},
		{name: "range pattern", lines: []string{`printf 'a\nb\nc\nd\n' | awk '/b/,/c/'`}, out: "b\nc\n"},
		{name: "numeric compare of fields", lines: []string{`printf '5\n15\n25\n' | awk '$1 > 10'; echo '10 9' | awk '{ print ($1 > $2) }'; awk 'BEGIN { print ("10" > "9") }'`},
			out: "15\n25\n1\n0\n"},
		{name: "string functions", lines: []string{`awk 'BEGIN { s = "hello world"; gsub(/o/, "0", s); print s; print length(s), substr(s, 1, 4), index(s, "w"), toupper(s) }'`},
			out: "hell0 w0rld\n11 hell 7 HELL0 W0RLD\n"},
		{name: "split", lines: []string{`awk 'BEGIN { n = split("a,b,c", arr, ","); print n, arr[3]; print split("x.y", p, ".") }'`}, out: "3 c\n2\n"},
		{name: "sub and match", lines: []string{`awk 'BEGIN { s = "aaa"; sub(/a/, "[&]", s); print s; if (match("foobar", /o+/)) print RSTART, RLENGTH }'`}, out: "[a]aa\n2 2\n"},
		{name: "functions", lines: []string{`awk 'function f(n) { return n <= 1 ? 1 : n * f(n-1) } BEGIN { print f(5) }'`}, out: "120\n"},
		{name: "array argument", lines: []string{`awk 'function fill(a) { a["x"] = 1 } BEGIN { fill(arr); print arr["x"] }'`}, out: "1\n"},
		{name: "assign field", lines: []string{`echo 'a b c' | awk '{ $2 = "X"; print; print NF }'; echo 'a b c' | awk '{ NF = 2; print }'`}, out: "a X c\n3\na b\n"},
		{name: "OFS rebuild", lines: []string{`echo a,b | awk 'BEGIN{FS=","; OFS="-"} { $1 = $1; print }'`}, out: "a-b\n"},
		{name: "loops", lines: []string{`awk 'BEGIN { i = 0; while (i < 3) { printf "%d ", i; i++ }; do { i-- } while (i > 0); for (j = 0; j < 2; j++) printf "j"; print "", i }'`},
			out: "0 1 2 jj 0\n"},
		{name: "next", lines: []string{`printf '1\n2\n3\n' | awk '$1 == 2 { next } { print }'`}, out: "1\n3\n"},
		{name: "exit status", lines: []string{`awk 'BEGIN { exit 3 }'; echo $?`}, out: "3\n"},
		{name: "exit runs END", lines: []string{`printf '1\n2\n' | awk '{ print; exit } END { print "end" }'`}, out: "1\nend\n"},
		{name: "-v", lines: []string{`awk -v x=5 'BEGIN { print x * 2 }'`}, out: "10\n"},
		{name: "number output", lines: []string{`awk 'BEGIN { x = 0.1 + 0.2; print x; print 1e6, 100000000, 2^3^2, -2^2, 1 " " 2+3, int(3.9), int(-3.9) }'`},
			out: "0.3\n1000000 100000000 512 -4 1 5 3 -3\n"},
		{name: "uninitialized", lines: []string{`awk 'BEGIN { print x + 0, length(x), (x == 0), (x == "") }'`}, out: "0 0 1 1\n"},
		{name: "in and delete", lines: []string{`awk 'BEGIN { a["k"]; if ("k" in a) print "yes"; if (!("z" in a)) print "no"; a[2]; delete a["k"]; print length(a); delete a; print length(a) }'`},
			out: "yes\nno\n1\n0\n"},
		{name: "multiple subscripts", lines: []string{`awk 'BEGIN { a[1,2] = 3; for (k in a) { split(k, p, SUBSEP); print p[1], p[2], a[1,2] }; if ((1,2) in a) print "in" }'`},
			out: "1 2 3\nin\n"},
		{name: "redirect to file", lines: []string{`awk 'BEGIN { print "hi" > "o.txt"; print "there" > "o.txt" }'; cat o.txt`}, out: "hi\nthere\n"},
		{name: "pipe to command", lines: []string{`awk 'BEGIN { print "b"; print "b\na" | "sort" }'`}, out: "b\na\nb\n"},
		{name: "command getline", lines: []string{`awk 'BEGIN { "echo hi" | getline x; print "got " x }'`}, out: "got hi\n"},
		{name: "file getline", files: map[string]string{"g.txt": "r1\nr2\n"}, lines: []string{`awk 'BEGIN { while ((getline line < "g.txt") > 0) n++; print n, line }'`}, out: "2 r2\n"},
		{name: "main getline", lines: []string{`printf '1\n2\n3\n' | awk 'NR==1 { getline; print "after: " $0 }'`}, out: "after: 2\n"},
		{name: "system", lines: []string{`awk 'BEGIN { system("echo sys") }'`}, out: "sys\n"},
		{name: "paragraph mode", lines: []string{`printf 'a\nb\n\nc\n' | awk 'BEGIN{RS=""} {print NR": "$1"-"$2}'`}, out: "1: a-b\n2: c-\n"},
		{name: "last fields", lines: []string{`echo 'a b c' | awk '{print $NF, $(NF-1), length}'`}, out: "c b 5\n"},
		{name: "files and FNR", files: two, lines: []string{`awk '{ print FILENAME, FNR, NR }' f1 f2`}, out: "f1 1 1\nf1 2 2\nf2 1 3\n"},
		{name: "operand assignment", files: two, lines: []string{`awk '{ print v, $0 }' v=1 f2`}, out: "1 c\n"},
		{name: "program file", files: map[string]string{"p.awk": "{ n++ }\nEND { print n }\n"}, lines: []string{`printf 'x\ny\n' | awk -f p.awk`}, out: "2\n"},
		{name: "ENVIRON", lines: []string{`export ZZ=1; awk 'BEGIN { print ENVIRON["ZZ"] }'`}, out: "1\n"},
		{name: "character classes", lines: []string{`echo ab12 | awk '{ gsub(/[[:digit:]]/, ""); print }'`}, out: "ab\n"},
		{name: "missing printf arguments", lines: []string{`awk 'BEGIN { printf "%s %s|\n", "only" }'`}, out: "only |\n"},
		{name: "syntax error", lines: []string{`awk 'BEGIN { print ( }'`}, err: "syntax error", status: 2},
		{name: "missing file", lines: []string{`awk '{ print }' nope`}, err: "cannot open", status: 2},
	})
}
