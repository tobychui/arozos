// Copied from src/mod/agi/agi.strings_test.go; keep the two in step.

package playground

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/robertkrimen/otto"
)

// newStringFixVM is a bare VM with the string fixes installed
func newStringFixVM(t *testing.T) *otto.Otto {
	t.Helper()
	vm := otto.New()
	if err := installStringFixes(vm, &stringPosCache{}); err != nil {
		t.Fatalf("installStringFixes: %v", err)
	}
	return vm
}

// runInt runs a script that ends in a number and returns it
func runInt(t *testing.T, vm *otto.Otto, script string) int {
	t.Helper()
	v, err := vm.Run(script)
	if err != nil {
		t.Fatalf("%s: %v", script, err)
	}
	n, err := v.ToInteger()
	if err != nil {
		t.Fatalf("%s: not a number: %v", script, v)
	}
	return int(n)
}

// refIndexOf is the ECMAScript algorithm on UTF-16 code units
func refIndexOf(s, search string, pos int) int {
	S, T := utf16.Encode([]rune(s)), utf16.Encode([]rune(search))
	start := pos
	if start < 0 {
		start = 0
	}
	if start > len(S) {
		start = len(S)
	}
	for k := start; k+len(T) <= len(S); k++ {
		if equal16(S[k:k+len(T)], T) {
			return k
		}
	}
	return -1
}

// refLastIndexOf is the ECMAScript algorithm on UTF-16 code units
func refLastIndexOf(s, search string, pos int) int {
	S, T := utf16.Encode([]rune(s)), utf16.Encode([]rune(search))
	start := pos
	if start < 0 {
		start = 0
	}
	if start > len(S) {
		start = len(S)
	}
	for k := start; k >= 0; k-- {
		if k+len(T) <= len(S) && equal16(S[k:k+len(T)], T) {
			return k
		}
	}
	return -1
}

func equal16(a, b []uint16) bool {
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// jsString quotes s for a script. Characters outside the Basic Multilingual
// Plane go in as raw UTF-8: Otto's parser turns a surrogate pair written as
// two \u escapes into two U+FFFD, not into the character. Other non-ASCII
// characters, and invalid bytes (as U+FFFD), are escaped.
func jsString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case r == '\n':
			b.WriteString(`\n`)
		case r >= 0x20 && r < 0x7f:
			b.WriteRune(r)
		case r >= 0x10000:
			b.WriteRune(r)
		default:
			fmt.Fprintf(&b, `\u%04X`, r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

const (
	eAcute  = "é"          // one UTF-8 byte pair, one UTF-16 unit
	nihon   = "日本"         // three bytes each, one unit each
	grin    = "\U0001F600" // four bytes, a surrogate pair (two units)
	invalid = "\xff"       // a stray byte: U+FFFD, one unit
)

func TestIndexOfWithPosition(t *testing.T) {
	vm := newStringFixVM(t)
	tests := []struct {
		name   string
		s      string
		search string
		pos    int
		want   int
	}{
		{"ascii", "ab\ncd\n", "\n", 3, 5},
		{"accented, after the accent", "caf" + eAcute + "\nna" + eAcute + "ve\nend\n", "\n", 5, 10},
		{"accented, the bug case", "café\nnaïve\nend\n", "\n", 5, 10},
		{"cjk", nihon + " ab\ncd\n", "\n", 3, 5},
		{"cjk, second line", nihon + " ab\ncd\n", "\n", 6, 8},
		{"surrogate pair before", grin + "x\ny\n", "\n", 1, 3},
		{"position inside a surrogate pair", "a" + grin + "b", "b", 2, 3},
		{"empty search inside a surrogate pair", "a" + grin + "b", "", 2, 2},
		{"start at the match", "x" + eAcute + "y", "y", 2, 2},
		{"negative position", eAcute + "y", "y", -5, 1},
		{"past the end", eAcute + "y", "y", 9, -1},
		{"empty search past the end", eAcute + "y", "", 9, 2},
		{"not found", nihon, "x", 0, -1},
		{"non-ASCII search", "a" + nihon + "b" + nihon, nihon, 2, 4},
		{"invalid byte", invalid + "ab", "b", 1, 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if ref := refIndexOf(tt.s, tt.search, tt.pos); ref != tt.want {
				t.Fatalf("test case is wrong: reference gives %d, case says %d", ref, tt.want)
			}
			got := runInt(t, vm, jsString(tt.s)+".indexOf("+jsString(tt.search)+", "+itoa(tt.pos)+")")
			if got != tt.want {
				t.Errorf("indexOf = %d, want %d", got, tt.want)
			}
		})
	}
}

func TestIndexOfWithoutPositionUnchanged(t *testing.T) {
	vm := newStringFixVM(t)
	if got := runInt(t, vm, jsString(nihon+"ab")+`.indexOf("b")`); got != 3 {
		t.Errorf("indexOf without a position = %d, want 3", got)
	}
	if got := runInt(t, vm, `"abc".indexOf()`); got != -1 {
		t.Errorf(`"abc".indexOf() = %d, want -1 (searches for "undefined")`, got)
	}
	if got := runInt(t, vm, `"xundefined".indexOf()`); got != 1 {
		t.Errorf(`"xundefined".indexOf() = %d, want 1`, got)
	}
}

func TestIndexOfPositionConversion(t *testing.T) {
	vm := newStringFixVM(t)
	tests := []struct {
		script string
		want   int
	}{
		{`"abcabc".indexOf("a", NaN)`, 0},
		{`"abcabc".indexOf("a", 1.9)`, 3},
		{`"abcabc".indexOf("a", "2")`, 3},
		{`"abcabc".indexOf("a", Infinity)`, -1},
		{`"abcabc".indexOf("a", -Infinity)`, 0},
		{`"abcabc".indexOf("a", undefined)`, 0},
		{`"abcabc".indexOf("", Infinity)`, 6},
	}
	for _, tt := range tests {
		if got := runInt(t, vm, tt.script); got != tt.want {
			t.Errorf("%s = %d, want %d", tt.script, got, tt.want)
		}
	}
}

func TestLastIndexOf(t *testing.T) {
	vm := newStringFixVM(t)
	tests := []struct {
		name   string
		s      string
		search string
		pos    string // "" = no position argument
		want   int
	}{
		{"cjk, the bug case", nihon + "\nab\n", "\n", "2", 2},
		{"accented", "caf" + eAcute + "\nnaïve\nend\n", "\n", "9", 4},
		{"no position", nihon + "\nab\n", "\n", "", 5},
		{"undefined position", nihon + "\nab\n", "\n", "undefined", 5},
		{"NaN position", nihon + "\nab\n", "\n", "NaN", 5},
		{"negative position", "ab" + eAcute, "a", "-3", 0},
		{"negative position, not at 0", "ab" + eAcute, "b", "-3", -1},
		{"position inside a surrogate pair", "a" + grin + "b", grin, "2", 1},
		{"match running past the position", "x" + eAcute + "yz", "yz", "2", 2},
		{"past the end", eAcute + "y" + eAcute, "y", "99", 1},
		{"empty search", nihon + "ab", "", "1", 1},
		{"empty search past the end", nihon + "ab", "", "99", 4},
		{"not found", nihon, "x", "", -1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			call := jsString(tt.s) + ".lastIndexOf(" + jsString(tt.search)
			if tt.pos != "" {
				call += ", " + tt.pos
			}
			got := runInt(t, vm, call+")")
			if got != tt.want {
				t.Errorf("%s) = %d, want %d", call, got, tt.want)
			}
		})
	}
}

func TestSearch(t *testing.T) {
	vm := newStringFixVM(t)
	text := jsString("café\nnaïve\nend\n")
	tests := []struct {
		name   string
		script string
		want   int
	}{
		{"regexp after non-ASCII", text + `.search(/end/)`, 11},
		{"string pattern", text + `.search("e.d")`, 11},
		{"no match", text + `.search(/zzz/)`, -1},
		{"case-insensitive", jsString(nihon+"ABC") + `.search(/b/i)`, 3},
		{"surrogate pair before", jsString(grin+"ab") + `.search(/b/)`, 3},
		{"no argument", `"abc".search()`, 0},
		{"ascii unchanged", `"hello world".search(/o w/)`, 4},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := runInt(t, vm, tt.script); got != tt.want {
				t.Errorf("%s = %d, want %d", tt.script, got, tt.want)
			}
		})
	}
}

func TestSearchInvalidPatternThrowsLikeRegExp(t *testing.T) {
	vm := newStringFixVM(t)
	//Otto reports an invalid pattern as a TypeError; search must throw the
	//same error the RegExp constructor does, not a different one
	v, err := vm.Run(`function thrown(f) { try { f(); return "nothing"; } catch (e) { return e.name + ": " + e.message; } }
		[thrown(function () { "a(b".search("("); }), thrown(function () { new RegExp("("); })].join(" | ")`)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	parts := strings.Split(v.String(), " | ")
	if parts[0] == "nothing" || parts[0] != parts[1] {
		t.Errorf("search threw %q, want what new RegExp throws: %q", parts[0], parts[1])
	}
}

func TestSearchKeepsLastIndex(t *testing.T) {
	vm := newStringFixVM(t)
	got := runInt(t, vm, `var re = /b/g; re.lastIndex = 2; var i = "abab".search(re); i * 10 + re.lastIndex`)
	// search starts at 0 whatever lastIndex says (finds 1) and leaves lastIndex at 2
	if got != 12 {
		t.Errorf("search on a global regexp: index*10+lastIndex = %d, want 12", got)
	}
}

func TestStringFixesThisValue(t *testing.T) {
	vm := newStringFixVM(t)
	if got := runInt(t, vm, `String.prototype.indexOf.call(12345, "4", 1)`); got != 3 {
		t.Errorf("indexOf on a number = %d, want 3", got)
	}
	if got := runInt(t, vm, `new String("`+"\\u00e9"+`ab").indexOf("b", 1)`); got != 2 {
		t.Errorf("indexOf on a String object = %d, want 2", got)
	}
	for _, fn := range []string{"indexOf", "lastIndexOf", "search"} {
		_, err := vm.Run(`String.prototype.` + fn + `.call(null, "a")`)
		if err == nil || !strings.Contains(err.Error(), "TypeError") {
			t.Errorf("%s on null: got %v, want a TypeError", fn, err)
		}
	}
}

func TestStringFixesStayNonEnumerable(t *testing.T) {
	vm := newStringFixVM(t)
	v, err := vm.Run(`var keys = []; for (var k in "ab") { keys.push(k); } keys.join(",")`)
	if err != nil {
		t.Fatalf("enumerate: %v", err)
	}
	if s := v.String(); s != "0,1" {
		t.Errorf("enumerable keys of a string = %q, want \"0,1\"", s)
	}
}

func TestLineLoopOnNonASCIIText(t *testing.T) {
	vm := newStringFixVM(t)
	v, err := vm.Run(`var text = "café\nnaïve\n日本\nend";
		var lines = [], pos = 0, nl;
		while ((nl = text.indexOf("\n", pos)) >= 0) { lines.push(text.substring(pos, nl)); pos = nl + 1; }
		lines.push(text.substring(pos));
		JSON.stringify(lines)`)
	if err != nil {
		t.Fatalf("loop: %v", err)
	}
	want := `["caf` + eAcute + `","na` + "ï" + `ve","` + nihon + `","end"]`
	if v.String() != want {
		t.Errorf("lines = %s, want %s", v.String(), want)
	}
}

// TestStringFixesMatchReference compares the fixed functions with the
// ECMAScript algorithm on random strings mixing every kind of character
func TestStringFixesMatchReference(t *testing.T) {
	vm := newStringFixVM(t)
	pieces := []string{"a", "b", "\n", eAcute, nihon[:3], grin, invalid}
	r := rand.New(rand.NewSource(7))
	random := func(n int) string {
		var b strings.Builder
		for i := 0; i < n; i++ {
			b.WriteString(pieces[r.Intn(len(pieces))])
		}
		return b.String()
	}
	for i := 0; i < 400; i++ {
		s := random(r.Intn(12))
		search := random(r.Intn(3))
		if strings.Contains(search, invalid) {
			continue //a search string never holds raw invalid bytes
		}
		pos := r.Intn(20) - 4
		vm.Set("S", s)
		vm.Set("T", search)
		if got, want := runInt(t, vm, "S.indexOf(T, "+itoa(pos)+")"), refIndexOf(s, search, pos); got != want {
			t.Errorf("%q.indexOf(%q, %d) = %d, want %d", s, search, pos, got, want)
		}
		if got, want := runInt(t, vm, "S.lastIndexOf(T, "+itoa(pos)+")"), refLastIndexOf(s, search, pos); got != want {
			t.Errorf("%q.lastIndexOf(%q, %d) = %d, want %d", s, search, pos, got, want)
		}
	}
}

// TestStringFixesCacheSequences calls the functions many times on the same
// strings at random positions, forward and backward, switching between two
// strings and a copy with the same text, as loops in scripts do
func TestStringFixesCacheSequences(t *testing.T) {
	vm := newStringFixVM(t)
	pieces := []string{"a", "\n", eAcute, nihon[:3], grin, "xy"}
	r := rand.New(rand.NewSource(11))
	random := func(n int) string {
		var b strings.Builder
		for i := 0; i < n; i++ {
			b.WriteString(pieces[r.Intn(len(pieces))])
		}
		return b.String()
	}
	for round := 0; round < 20; round++ {
		texts := map[string]string{"A": random(40), "B": random(40)}
		if round%2 == 0 {
			texts["B"] = strings.Repeat("ab\n", 15) //an ASCII string between non-ASCII calls
		}
		vm.Set("A", texts["A"])
		vm.Set("B", texts["B"])
		if _, err := vm.Run(`var C = A.split("").join("")`); err != nil { //same text, other string
			t.Fatalf("copy: %v", err)
		}
		texts["C"] = texts["A"]
		for i := 0; i < 60; i++ {
			name := []string{"A", "A", "A", "B", "C"}[r.Intn(5)]
			search := []string{"\n", "a", eAcute, grin, ""}[r.Intn(5)]
			vm.Set("T", search)
			pos := r.Intn(70) - 5
			call := name + ".indexOf(T, " + itoa(pos) + ")"
			want := refIndexOf(texts[name], search, pos)
			if r.Intn(2) == 0 {
				call = name + ".lastIndexOf(T, " + itoa(pos) + ")"
				want = refLastIndexOf(texts[name], search, pos)
			}
			if got := runInt(t, vm, call); got != want {
				t.Fatalf("round %d call %d: %s with %s = %q, T = %q: got %d, want %d", round, i, call, name, texts[name], search, got, want)
			}
		}
	}
}

func itoa(n int) string {
	v, _ := otto.ToValue(n)
	return v.String()
}
