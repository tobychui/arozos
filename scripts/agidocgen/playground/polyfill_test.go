// Copied from src/mod/agi/agi.polyfill_test.go; keep the two in step.

package playground

import (
	"encoding/json"
	"math/bits"
	"math/rand"
	"sort"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/robertkrimen/otto"
)

func newPolyfillVM(t *testing.T) *otto.Otto {
	t.Helper()
	vm := otto.New()
	if err := installJSExtensions(vm); err != nil {
		t.Fatalf("installJSExtensions: %v", err)
	}
	//A character outside the BMP. Scripts cannot write it as two \u escapes:
	//Otto's parser turns each half into U+FFFD.
	if err := vm.Set("GRIN", grin); err != nil {
		t.Fatalf("set GRIN: %v", err)
	}
	return vm
}

// showJS runs code (statements; the last expression is the result) and
// describes the result: numbers and booleans as JavaScript prints them,
// undefined as "undefined", "throws <name>" for an exception, and anything
// else as JSON.
func showJS(t *testing.T, vm *otto.Otto, code string) string {
	t.Helper()
	if err := vm.Set("caseCode", code); err != nil {
		t.Fatalf("set code: %v", err)
	}
	v, err := vm.Run(`(function () {
		var r;
		try {
			r = eval(caseCode);
		} catch (e) {
			return "throws " + (e && e.name);
		}
		if (r === undefined) {
			return "undefined";
		}
		if (typeof r === "number" || typeof r === "boolean") {
			return String(r);
		}
		return JSON.stringify(r);
	})()`)
	if err != nil {
		t.Fatalf("%s: %v", code, err)
	}
	return v.String()
}

type jsCase struct {
	name string
	code string
	want string
}

func runJSCases(t *testing.T, cases []jsCase) {
	t.Helper()
	vm := newPolyfillVM(t)
	for _, c := range cases {
		if got := showJS(t, vm, c.code); got != c.want {
			t.Errorf("%s: %s\n got %s\nwant %s", c.name, c.code, got, c.want)
		}
	}
}

func TestArrayPolyfills(t *testing.T) {
	runJSCases(t, []jsCase{
		{"includes NaN", `[1, 2, NaN].includes(NaN)`, "true"},
		{"includes from", `[1, 2, 3].includes(2, 2)`, "false"},
		{"includes negative from", `[1, 2, 3].includes(3, -1)`, "true"},
		{"includes hole", `[, 1].includes(undefined)`, "true"},
		{"includes array-like", `Array.prototype.includes.call({length: 2, 0: "a", 1: "b"}, "b")`, "true"},
		{"find", `[5, 12, 8].find(function (x) { return x > 6; })`, "12"},
		{"find none", `[5, 12, 8].find(function (x) { return x > 99; })`, "undefined"},
		{"findIndex none", `[5, 12, 8].findIndex(function (x) { return x > 99; })`, "-1"},
		{"findLast", `[5, 12, 8].findLast(function (x) { return x > 6; })`, "8"},
		{"findLastIndex", `[5, 12, 8].findLastIndex(function (x) { return x > 6; })`, "2"},
		{"find needs a function", `[1, 2].find(5)`, "throws TypeError"},
		{"fill", `[1, 2, 3, 4].fill(0, 1, -1)`, "[1,0,0,4]"},
		{"copyWithin", `[1, 2, 3, 4, 5].copyWithin(0, 3)`, "[4,5,3,4,5]"},
		{"copyWithin overlapping", `[1, 2, 3, 4, 5].copyWithin(1, 0, 3)`, "[1,1,2,3,5]"},
		{"flat", `[1, [2, [3, [4]]]].flat()`, "[1,2,[3,[4]]]"},
		{"flat Infinity", `[1, [2, [3, [4]]]].flat(Infinity)`, "[1,2,3,4]"},
		{"flat skips holes", `[1, , 3].flat()`, "[1,3]"},
		{"flatMap", `[1, 2].flatMap(function (x) { return [x, [x * 10]]; })`, "[1,[10],2,[20]]"},
		{"at", `[1, 2, 3].at(-1)`, "3"},
		{"at out of range", `[1].at(5)`, "undefined"},
		{"from string by code point", `Array.from("a\u00e9" + GRIN).length`, "3"},
		{"from array-like with map", `Array.from({length: 3}, function (v, i) { return i * 2; })`, "[0,2,4]"},
		{"from Set", `Array.from(new Set([1, 1, 2]))`, "[1,2]"},
		{"from Map", `Array.from(new Map([["a", 1]]))`, `[["a",1]]`},
		{"from entries iterator", `Array.from([1, 2].entries())`, "[[0,1],[1,2]]"},
		{"from keys iterator", `Array.from(["x", "y"].keys())`, "[0,1]"},
		{"from null", `Array.from(null)`, "throws TypeError"},
		{"of", `Array.of(7)`, "[7]"},
		{"toSorted copies", `var a = [3, 1, 2]; var b = a.toSorted(); [a, b]`, "[[3,1,2],[1,2,3]]"},
		{"toReversed", `[1, 2, 3].toReversed()`, "[3,2,1]"},
		{"toSpliced", `[1, 2, 3].toSpliced(1, 1, "x")`, `[1,"x",3]`},
		{"with", `[1, 2, 3].with(-1, 9)`, "[1,2,9]"},
		{"with out of range", `[1].with(3, 0)`, "throws RangeError"},
	})
}

func TestSortPolyfill(t *testing.T) {
	runJSCases(t, []jsCase{
		{"default order is by string", `[10, 9, 1].sort()`, "[1,10,9]"},
		{"undefined and holes go last", `var a = [3, undefined, 1, , 2].sort(); [a[0], a[1], a[2], a[3] === undefined, 3 in a, 4 in a, a.length]`, "[1,2,3,true,true,false,5]"},
		{"compare function", `["b", "a", "c"].sort(function (x, y) { return x < y ? 1 : -1; })`, `["c","b","a"]`},
		{"compare returning NaN keeps order", `[3, 1, 2].sort(function () { return NaN; })`, "[3,1,2]"},
		{"returns the array", `var a = [2, 1]; a.sort() === a`, "true"},
		{"compare must be a function", `[1, 2].sort("x")`, "throws TypeError"},
		{"compare exceptions propagate", `[2, 1].sort(function () { throw new RangeError("x"); })`, "throws RangeError"},
		{"the very value thrown", `var thrown = {code: 7}; try { [2, 1].sort(function () { throw thrown; }); } catch (e) { e === thrown; }`, "true"},
		{"a compare function that throws once", `var n = 0; [2, 1, 3].sort(function (a, b) { if (n++ === 0) { throw new TypeError("once"); } return a - b; })`, "throws Error"},
		{"array untouched when compare throws", `var a = [3, 1, 2]; try { a.sort(function () { throw 1; }); } catch (e) {} a`, "[3,1,2]"},
		{"default order by UTF-16 units", `var a = [String.fromCharCode(0xE000), GRIN, "z"].sort(); [a[0] === "z", a[1] === GRIN, a[2] === String.fromCharCode(0xE000)]`, "[true,true,true]"},
		{"compare returning booleans and strings", `[3, 1, 2].sort(function (a, b) { return String(a - b); })`, "[1,2,3]"},
		{"array-like", `var o = {length: 3, 0: "c", 1: "a", 2: "b"}; Array.prototype.sort.call(o); [o[0], o[1], o[2]]`, `["a","b","c"]`},
		{"sparse array-like", `var o = {length: 4, 0: "b", 2: "a"}; Array.prototype.sort.call(o); [o[0], o[1], 2 in o, 3 in o, o.length]`, `["a","b",false,false,4]`},
		{"empty array-like", `var o = {length: 0}; Array.prototype.sort.call(o) === o`, "true"},
		{"compare throws on a sparse array", `var a = [3, , 1]; var thrown = {}; try { a.sort(function () { throw thrown; }); } catch (e) { [e === thrown, 1 in a, a[0], a[2]]; }`, "[true,false,3,1]"},
		{"toString throws in default order", `[{toString: function () { throw new RangeError("t"); }}, 1].sort()`, "throws RangeError"},
		{"toString of undefined and holes not called", `[undefined, , "b", "a"].sort().length`, "4"},
		{"stable default order", `var a = [{s: "b", i: 0}, {s: "a", i: 1}, {s: "b", i: 2}, {s: "a", i: 3}];
			a.forEach(function (o) { o.toString = function () { return this.s; }; });
			a.sort().map(function (o) { return o.i; })`, "[1,3,0,2]"},
	})
}

// TestMergeSort checks order, stability and the number of comparisons
func TestMergeSort(t *testing.T) {
	type item struct{ key, pos int }
	r := rand.New(rand.NewSource(3))
	shapes := map[string]func(s []item){
		"random": func(s []item) {},
		"sorted": func(s []item) {
			sort.SliceStable(s, func(i, j int) bool { return s[i].key < s[j].key })
		},
		"reversed": func(s []item) {
			sort.SliceStable(s, func(i, j int) bool { return s[i].key > s[j].key })
		},
		"partly sorted": func(s []item) {
			sort.SliceStable(s, func(i, j int) bool { return s[i].key < s[j].key })
			for x := 0; x < len(s)/50; x++ {
				a, b := r.Intn(len(s)), r.Intn(len(s))
				s[a], s[b] = s[b], s[a]
			}
		},
	}
	for _, n := range []int{0, 1, 2, 7, 8, 9, 16, 17, 100, 1000, 5000} {
		for _, keys := range []int{1, 3, 50, 1 << 30} {
			for name, shape := range shapes {
				s := make([]item, n)
				for i := range s {
					s[i].key = r.Intn(keys)
				}
				shape(s)
				for i := range s {
					s[i].pos = i
				}
				want := append([]item(nil), s...)
				sort.SliceStable(want, func(i, j int) bool { return want[i].key < want[j].key })
				calls := 0
				mergeSort(s, func(a, b item) bool {
					calls++
					return a.key < b.key
				})
				for i := range s {
					if s[i] != want[i] {
						t.Fatalf("%s n=%d keys=%d: item %d is %v, want %v", name, n, keys, i, s[i], want[i])
					}
				}
				limit := n * bits.Len(uint(n))
				switch {
				case name == "sorted" || keys == 1:
					limit = n
				case name == "reversed" || name == "partly sorted":
					limit = n*bits.Len(uint(n))/2 + n
				}
				if calls > limit {
					t.Errorf("%s n=%d keys=%d: %d comparisons, more than %d", name, n, keys, calls, limit)
				}
			}
		}
	}
}

func TestGallop(t *testing.T) {
	for n := 0; n < 40; n++ {
		for first := 0; first <= n; first++ {
			checked := 0
			got := gallop(n, func(x int) bool {
				if x < 0 || x >= n {
					t.Fatalf("n=%d: pred(%d) out of range", n, x)
				}
				checked++
				return x >= first
			})
			if got != first {
				t.Errorf("gallop(%d) with first true at %d = %d", n, first, got)
			}
			if limit := 2*bits.Len(uint(first+1)) + 1; checked > limit {
				t.Errorf("n=%d first=%d: %d checks, more than %d", n, first, checked, limit)
			}
		}
	}
}

func TestLessUTF16(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"a", "b", true},
		{"b", "a", false},
		{"a", "a", false},
		{"a", "ab", true},
		{"ab", "a", false},
		{"", "a", true},
		{grin, "\uE000", true},
		{"\uE000", grin, false},
		{"\uFFFF", grin, false},
		{grin, "\U0001F601", true},
		{"\u00E9", "\u00EA", true},
		{"x" + grin, "x\uE000", true},
	}
	for _, c := range cases {
		if got := lessUTF16(c.a, c.b); got != c.want {
			t.Errorf("lessUTF16(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}

// TestSortIsStable compares sorting by a key with many ties against Go's
// stable sort
func TestSortIsStable(t *testing.T) {
	vm := newPolyfillVM(t)
	rng := rand.New(rand.NewSource(7))
	for round := 0; round < 100; round++ {
		n := rng.Intn(80)
		keys := make([]int, n)
		parts := make([]string, n)
		for i := range keys {
			keys[i] = rng.Intn(5)
			parts[i] = "{k: " + itoa(keys[i]) + ", i: " + itoa(i) + "}"
		}
		got := showJS(t, vm, `[`+strings.Join(parts, ",")+`].sort(function (a, b) { return a.k - b.k; }).map(function (o) { return o.i; })`)

		want := make([]int, n)
		for i := range want {
			want[i] = i
		}
		sort.SliceStable(want, func(a, b int) bool { return keys[want[a]] < keys[want[b]] })
		wantJSON, _ := json.Marshal(want)
		if got != string(wantJSON) {
			t.Fatalf("round %d keys %v:\n got %s\nwant %s", round, keys, got, wantJSON)
		}
	}
}

func TestObjectPolyfills(t *testing.T) {
	runJSCases(t, []jsCase{
		{"assign", `Object.assign({a: 1}, {b: 2}, null, {a: 3})`, `{"a":3,"b":2}`},
		{"assign string source", `Object.assign({}, "ab")`, `{"0":"a","1":"b"}`},
		{"assign to null", `Object.assign(null)`, "throws TypeError"},
		{"entries", `Object.entries({a: 1, b: "x"})`, `[["a",1],["b","x"]]`},
		{"values", `Object.values({a: 1, b: "x"})`, `[1,"x"]`},
		{"fromEntries", `Object.fromEntries([["a", 1], ["b", 2]])`, `{"a":1,"b":2}`},
		{"fromEntries Map", `Object.fromEntries(new Map([["k", "v"]]))`, `{"k":"v"}`},
		{"fromEntries bad entry", `Object.fromEntries([1])`, "throws TypeError"},
		{"is", `[Object.is(NaN, NaN), Object.is(0, -0), Object.is("a", "a")]`, "[true,false,true]"},
		{"hasOwn", `[Object.hasOwn({a: 1}, "a"), Object.hasOwn({}, "toString")]`, "[true,false]"},
		{"getOwnPropertyDescriptors", `Object.getOwnPropertyDescriptors({a: 1}).a.value`, "1"},
		{"groupBy", `var g = Object.groupBy([1, 2, 3], function (x) { return x % 2 ? "odd" : "even"; }); [Object.keys(g), g.odd, g.even, Object.getPrototypeOf(g)]`, `[["odd","even"],[1,3],[2],null]`},
		{"Map.groupBy", `Map.groupBy([1, 2, 3], function (x) { return x % 2; }).get(1)`, "[1,3]"},
		{"globalThis", `globalThis.globalThis === globalThis && typeof globalThis.Map`, `"function"`},
	})
}

func TestStringPolyfills(t *testing.T) {
	runJSCases(t, []jsCase{
		{"includes", `["abc".includes("b"), "abc".includes("a", 1), "a\u00e9b".includes("b", 2)]`, "[true,false,true]"},
		{"includes regexp", `"abc".includes(/b/)`, "throws TypeError"},
		{"startsWith position (Otto ignored it)", `"abc".startsWith("c", 2)`, "true"},
		{"startsWith non-ASCII", `["a\u00e9b".startsWith("b", 2), (GRIN + "x").startsWith("x", 2), (GRIN + "x").startsWith("x", 1)]`, "[true,true,false]"},
		{"startsWith clamps", `["abc".startsWith("a", -5), "abc".startsWith("", 9), "abc".startsWith("b", -5)]`, "[true,true,false]"},
		{"startsWith regexp", `"abc".startsWith(/a/)`, "throws TypeError"},
		{"endsWith", `["abc".endsWith("b", 2), "a\u00e9b".endsWith("\u00e9", 2), "abc".endsWith("c", 99), "abc".endsWith("a", 0)]`, "[true,true,true,false]"},
		{"repeat", `["ab".repeat(3), "x".repeat(0), "".repeat(5), "x".repeat(2.9)]`, `["ababab","","","xx"]`},
		{"repeat negative", `"x".repeat(-1)`, "throws RangeError"},
		{"repeat Infinity", `"".repeat(Infinity)`, "throws RangeError"},
		{"repeat too long", `"x".repeat(1e10)`, "throws RangeError"},
		{"padStart", `["5".padStart(3, "0"), "abc".padStart(6, "12"), "abc".padStart(2), "x".padStart(3, "")]`, `["005","121abc","abc","x"]`},
		{"padEnd", `["abc".padEnd(5), "\u00e9".padEnd(3, "\u00e8") === "\u00e9\u00e8\u00e8"]`, `["abc  ",true]`},
		{"pad cuts a surrogate pair (browsers keep the lone half, Otto cannot)", `"x".padEnd(2, GRIN) === "x\ufffd"`, "true"},
		{"pad with surrogate pairs", `"x".padStart(5, GRIN) === GRIN + GRIN + "x"`, "true"},
		{"pad too long", `"x".padStart(1e10)`, "throws RangeError"},
		{"codePointAt", `[GRIN.codePointAt(0), GRIN.codePointAt(1), "\u00e9".codePointAt(0), "a".codePointAt()]`, "[128512,56832,233,97]"},
		{"codePointAt out of range", `"a".codePointAt(1)`, "undefined"},
		{"fromCodePoint", `String.fromCodePoint(65, 0x1F600) === "A" + GRIN`, "true"},
		{"fromCodePoint negative", `String.fromCodePoint(-1)`, "throws RangeError"},
		{"fromCodePoint fraction", `String.fromCodePoint(1.5)`, "throws RangeError"},
		{"at", `["abc".at(-1), "abc".at(0)]`, `["c","a"]`},
		{"at out of range", `"abc".at(3)`, "undefined"},
		{"replaceAll", `"a.b.c".replaceAll(".", "-")`, `"a-b-c"`},
		{"replaceAll patterns", `["a.b".replaceAll(".", "$&$&"), "x(y)z".replaceAll("(y)", "$$")]`, `["a..b","x$z"]`},
		{"replaceAll function", `"aXbX".replaceAll("X", function (m, i) { return i; })`, `"a1b3"`},
		{"replaceAll function non-ASCII", `"\u00e9X\u00e9X".replaceAll("X", function (m, i) { return i; }) === "\u00e91\u00e93"`, "true"},
		{"replaceAll empty search", `"ab".replaceAll("", "-")`, `"-a-b-"`},
		{"replaceAll special characters", `"a+b+c".replaceAll("+", "")`, `"abc"`},
		{"replaceAll global regexp", `"aa".replaceAll(/a/g, "b")`, `"bb"`},
		{"replaceAll non-global regexp", `"aa".replaceAll(/a/, "b")`, "throws TypeError"},
		{"matchAll", `Array.from("a1b22".matchAll(/[a-z](\d+)/g)).map(function (m) { return [m[0], m[1], m.index]; })`, `[["a1","1",0],["b22","22",2]]`},
		{"matchAll non-ASCII index", `Array.from("\u00e9a1".matchAll(/a(\d)/g))[0].index`, "1"},
		{"matchAll leaves lastIndex alone", `var re = /a/g; re.lastIndex = 1; Array.from("aa".matchAll(re)); re.lastIndex`, "1"},
		{"matchAll non-global", `"a".matchAll(/a/)`, "throws TypeError"},
		{"normalize", `["e\u0301".normalize() === "\u00e9", "\u00e9".normalize("NFD").length, "\ufb01".normalize("NFKC")]`, `[true,2,"fi"]`},
		{"normalize bad form", `"x".normalize("bad")`, "throws RangeError"},
		{"trimStart is Otto's own", `"  a ".trimStart()`, `"a "`},
		{"methods refuse null", `String.prototype.padStart.call(null, 3)`, "throws TypeError"},
	})
}

func TestNumberAndMathPolyfills(t *testing.T) {
	runJSCases(t, []jsCase{
		{"isNaN does not convert (Otto's did)", `[Number.isNaN("x"), Number.isNaN(NaN), Number.isNaN(undefined)]`, "[false,true,false]"},
		{"isFinite does not convert", `[Number.isFinite("12"), Number.isFinite(12), Number.isFinite(Infinity)]`, "[false,true,false]"},
		{"isInteger", `[Number.isInteger(5), Number.isInteger(5.5), Number.isInteger("5")]`, "[true,false,false]"},
		{"isSafeInteger", `[Number.isSafeInteger(Math.pow(2, 53) - 1), Number.isSafeInteger(Math.pow(2, 53))]`, "[true,false]"},
		{"constants", `[Number.EPSILON === Math.pow(2, -52), Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]`, "[true,9007199254740991,-9007199254740991]"},
		{"parseInt", `Number.parseInt === parseInt && Number.parseFloat === parseFloat`, "true"},
		{"log2 and log10 exact", `[Math.log2(8), Math.log2(1 << 29), Math.log10(1000), Math.log10(1e15), Math.log10(0.1), Math.log10(1e-300)]`, "[3,29,3,15,-1,-300]"},
		{"cbrt", `Math.cbrt(-27)`, "-3"},
		{"hypot", `[Math.hypot(3, 4), Math.hypot(), Math.hypot(-5)]`, "[5,0,5]"},
		{"hypot Infinity beats NaN", `Math.hypot(NaN, Infinity)`, "Infinity"},
		{"hypot NaN", `Math.hypot(1, NaN)`, "NaN"},
		{"hypot large values (as V8)", `Math.hypot(3e200, 4e200)`, "4.9999999999999995e+200"},
		{"fround", `Math.fround(5.05)`, "5.050000190734863"},
		{"sign", `[Math.sign(-3), Math.sign(2), 1 / Math.sign(-0)]`, "[-1,1,null]"},
		{"sign of -0", `1 / Math.sign(-0)`, "-Infinity"},
		{"clz32", `[Math.clz32(1), Math.clz32(0), Math.clz32(-1), Math.clz32(0x80000000)]`, "[31,32,0,0]"},
		{"imul", `[Math.imul(3, 4), Math.imul(0xffffffff, 5), Math.imul(0x7fffffff, 2)]`, "[12,-5,-2]"},
		{"hyperbolic", `[Math.sinh(0), Math.tanh(Infinity), Math.atanh(1), Math.acosh(1)]`, "[0,1,null,0]"},
		{"no argument", `Math.log2()`, "NaN"},
		{"trunc is Otto's own", `Math.trunc(-1.5)`, "-1"},
	})
}

func TestMapAndSetPolyfills(t *testing.T) {
	runJSCases(t, []jsCase{
		{"basics", `var m = new Map([["a", 1], ["b", 2]]); [m.set("c", 3).get("c"), m.size, m.has("a"), m.has("z")]`, "[3,3,true,false]"},
		{"NaN key", `var m = new Map(); m.set(NaN, "n"); m.get(NaN)`, `"n"`},
		{"-0 key becomes +0", `var m = new Map(); m.set(-0, "z"); [m.get(0), 1 / m.keys().next().value]`, `["z",null]`},
		{"string and number keys differ", `var m = new Map(); m.set("1", "s"); m.set(1, "n"); m.get("1") + m.get(1) + m.size`, `"sn2"`},
		{"objects by identity", `var a = {}, b = {}; var m = new Map([[a, 1], [b, 2]]); [m.get(a), m.get(b), m.has({})]`, "[1,2,false]"},
		{"functions as keys", `var f = function () {}; new Map([[f, 1]]).get(f)`, "1"},
		{"null, undefined and boolean keys", `var m = new Map([[null, 1], [undefined, 2], [true, 3], ["null", 4], [false, 5]]); [m.get(null), m.get(undefined), m.get(true), m.get("null"), m.get(false), m.size]`, "[1,2,3,4,5,5]"},
		{"special string keys", `var m = new Map([["__proto__", 1], ["toString", 2]]); [m.get("__proto__"), m.get("toString"), m.has("hasOwnProperty"), m.size]`, "[1,2,false,2]"},
		{"set keeps position", `var m = new Map([["a", 1], ["b", 2]]); m.set("a", 3); Array.from(m)`, `[["a",3],["b",2]]`},
		{"delete", `var m = new Map([["a", 1]]); [m.delete("a"), m.delete("a"), m.size]`, "[true,false,0]"},
		{"clear", `var m = new Map([[1, 1]]); m.clear(); [m.size, m.has(1)]`, "[0,false]"},
		{"forEach arguments", `var out = []; new Map([["k", "v"]]).forEach(function (v, k, m) { out.push(v, k, m instanceof Map); }); out`, `["v","k",true]`},
		{"forEach thisArg", `var o = {n: 0}; new Set([1, 2]).forEach(function (v) { this.n += v; }, o); o.n`, "3"},
		{"forEach skips deleted", `var m = new Map([[1, 1], [2, 2], [3, 3]]); var seen = []; m.forEach(function (v, k) { seen.push(k); if (k === 1) { m.delete(2); } }); seen`, "[1,3]"},
		{"forEach visits added", `var m = new Map([[1, 1]]); var seen = []; m.forEach(function (v, k) { seen.push(k); if (k < 3) { m.set(k + 1, 0); } }); seen`, "[1,2,3]"},
		{"forEach deleting the current entry", `var s = new Set([1, 2, 3]); var seen = []; s.forEach(function (v) { seen.push(v); s.delete(v); }); [seen, s.size]`, "[[1,2,3],0]"},
		{"iterator survives deletes", `var m = new Map([[1, 1], [2, 2], [3, 3]]); var it = m.keys(); var a = it.next().value; m.delete(1); m.delete(2); [a, it.next().value, it.next().done]`, "[1,3,true]"},
		{"iterator after clear", `var s = new Set([1, 2]); var it = s.values(); it.next(); s.clear(); s.add(5); [it.next().value, it.next().done]`, "[5,true]"},
		{"finished iterator stays done", `var s = new Set([1]); var it = s.values(); it.next(); it.next(); s.add(2); it.next().done`, "true"},
		{"Set entries", `Array.from(new Set(["a"]).entries())`, `[["a","a"]]`},
		{"Set from string", `Array.from(new Set("aab\u00e9")).join("|") === "a|b|\u00e9"`, "true"},
		{"Set chaining", `new Set().add(1).add(2).add(1).size`, "2"},
		{"Set -0", `[1 / Array.from(new Set([-0]))[0], new Set([0]).has(-0)]`, "[null,true]"},
		{"Map from Map", `var a = new Map([[1, 2]]); var b = new Map(a); b.set(3, 4); [a.size, b.size]`, "[1,2]"},
		{"Map needs new", `Map()`, "throws TypeError"},
		{"Set needs new", `Set([1])`, "throws TypeError"},
		{"incompatible receiver", `Map.prototype.get.call({}, 1)`, "throws TypeError"},
		{"Set method on a Map", `Set.prototype.has.call(new Map(), 1)`, "throws TypeError"},
		{"size on the prototype", `Map.prototype.size`, "throws TypeError"},
		{"not an entry", `new Map([1])`, "throws TypeError"},
		{"not iterable", `new Set(5)`, "throws TypeError"},
		{"JSON and keys see nothing", `var m = new Map([[1, 2]]); [JSON.stringify(m), Object.keys(m).length]`, `["{}",0]`},
		{"instanceof", `[new Map() instanceof Map, new Set() instanceof Set, typeof WeakMap]`, `[true,true,"function"]`},
		{"WeakMap", `var k = {}; var w = new WeakMap([[k, 1]]); [w.get(k), w.has(k), w.has({}), w.get("x") === undefined, w.delete(k), w.has(k), w.delete(1)]`, "[1,true,false,true,true,false,false]"},
		{"WeakMap primitive key", `new WeakMap().set("x", 1)`, "throws TypeError"},
		{"WeakSet", `var k = {}; var w = new WeakSet([k]); [w.has(k), w.delete(k), w.has(k), w.has(1)]`, "[true,true,false,false]"},
		{"WeakSet primitive", `new WeakSet().add(1)`, "throws TypeError"},
	})
}

// TestLazyCollections checks the globals that build Map, Set, WeakMap and
// WeakSet on first use, and that scripts can still define their own
func TestLazyCollections(t *testing.T) {
	cases := []jsCase{
		{"typeof builds them", `typeof Map + typeof Set + typeof WeakMap + typeof WeakSet`, `"functionfunctionfunctionfunction"`},
		{"assignment before use", `Map = 5; [Map, typeof Set, new Set([1]).size]`, `[5,"function",1]`},
		{"assignment after use", `var before = Map; Map = 7; [typeof before, Map]`, `["function",7]`},
		{"own constructor declared", `function Set(x) { this.mine = x; } new Set(3).mine`, "3"},
		{"var declaration", `var WeakMap = "mine"; WeakMap`, `"mine"`},
		{"not enumerable before use", `var k = []; for (var n in globalThis) { if (n === "Map") { k.push(n); } } k`, "[]"},
	}
	for _, c := range cases {
		//A fresh VM each, and the code runs at the top level of a script:
		//declarations there are what define globals
		vm := newPolyfillVM(t)
		v, err := vm.Run(c.code)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if err := vm.Set("topLevelResult", v); err != nil {
			t.Fatal(err)
		}
		if got := showJS(t, vm, "topLevelResult"); got != c.want {
			t.Errorf("%s: %s\n got %s\nwant %s", c.name, c.code, got, c.want)
		}
	}
}

// TestPolyfillsStayNonEnumerable makes sure for-in loops list what they
// listed before the polyfills
func TestPolyfillsStayNonEnumerable(t *testing.T) {
	runJSCases(t, []jsCase{
		{"built-ins", `var leaked = [];
			function check(name, obj) { for (var k in obj) { leaked.push(name + "." + k); } }
			check("Array.prototype", Array.prototype);
			check("String.prototype", String.prototype);
			check("Object", Object);
			check("Array", Array);
			check("String", String);
			check("Number", Number);
			check("Math", Math);
			check("Map.prototype", Map.prototype);
			check("Set.prototype", Set.prototype);
			check("a Map", new Map([[1, 2]]));
			check("a Set", new Set([1]));
			check("an iterator", [1].values());
			for (var k in globalThis) {
				if (/^(Map|Set|WeakMap|WeakSet|globalThis)$/.test(k)) { leaked.push(k); }
			}
			leaked`, "[]"},
		{"arrays and strings", `var keys = []; for (var x in [5, 6]) { keys.push(x); } for (x in "ab") { keys.push(x); } keys`, `["0","1","0","1"]`},
	})
}

// TestPolyfillsKeepWorkingBuiltins checks that built-ins Otto gets right are
// not replaced, and the broken ones are
func TestPolyfillsKeepWorkingBuiltins(t *testing.T) {
	vm := otto.New()
	if _, err := vm.Run(`var before = [Math.trunc, String.prototype.trimStart, Array.prototype.map, Math.cbrt,
		Number.isNaN, String.prototype.startsWith, Array.prototype.sort, Math.log10];`); err != nil {
		t.Fatal(err)
	}
	if err := installJSExtensions(vm); err != nil {
		t.Fatal(err)
	}
	if got := showJS(t, vm, `[before[0] === Math.trunc, before[1] === String.prototype.trimStart, before[2] === Array.prototype.map, before[3] === Math.cbrt,
		before[4] === Number.isNaN, before[5] === String.prototype.startsWith, before[6] === Array.prototype.sort, before[7] === Math.log10]`); got != "[true,true,true,true,false,false,false,false]" {
		t.Errorf("kept / replaced built-ins: %s", got)
	}
}

func refUnits(s string) []uint16 {
	return utf16.Encode([]rune(s))
}

func clampPos(pos, n int) int {
	if pos < 0 {
		return 0
	}
	if pos > n {
		return n
	}
	return pos
}

// TestStringPolyfillsMatchReference checks the Go string functions against
// the ECMAScript definitions, computed on UTF-16 code units
func TestStringPolyfillsMatchReference(t *testing.T) {
	vm := newPolyfillVM(t)
	rng := rand.New(rand.NewSource(11))
	alphabet := []string{"a", "b", eAcute, "\u65e5", grin}
	randomString := func(max int) string {
		var b strings.Builder
		for i := rng.Intn(max + 1); i > 0; i-- {
			b.WriteString(alphabet[rng.Intn(len(alphabet))])
		}
		return b.String()
	}
	for round := 0; round < 300; round++ {
		s := randomString(8)
		search := randomString(2)
		u := refUnits(s)
		su := refUnits(search)
		pos := rng.Intn(len(u)+5) - 2

		start := clampPos(pos, len(u))
		wantStarts := len(u)-start >= len(su) && equal16(u[start:start+len(su)], su)
		end := clampPos(pos, len(u))
		wantEnds := end >= len(su) && equal16(u[end-len(su):end], su)
		wantCode := "undefined"
		if pos >= 0 && pos < len(u) {
			cp := rune(u[pos])
			if utf16.IsSurrogate(cp) && cp < 0xDC00 && pos+1 < len(u) {
				cp = utf16.DecodeRune(cp, rune(u[pos+1]))
			}
			wantCode = itoa(int(cp))
		}
		got := showJS(t, vm, `var s = `+jsString(s)+`, q = `+jsString(search)+`;
			[s.startsWith(q, `+itoa(pos)+`), s.endsWith(q, `+itoa(pos)+`), String(s.codePointAt(`+itoa(pos)+`))]`)
		want := "[" + boolJSON(wantStarts) + "," + boolJSON(wantEnds) + `,"` + wantCode + `"]`
		if got != want {
			t.Fatalf("s=%q search=%q pos=%d:\n got %s\nwant %s", s, search, pos, got, want)
		}

		//padStart / padEnd: lone surrogates of a cut fill become U+FFFD
		fill := randomString(3)
		target := len(u) + rng.Intn(6) - 1
		fu := refUnits(fill)
		pad := []uint16{}
		for len(fu) > 0 && len(u)+len(pad) < target {
			pad = append(pad, fu[len(pad)%len(fu)])
		}
		wantStart := string(utf16.Decode(append(append([]uint16{}, pad...), u...)))
		wantEnd := string(utf16.Decode(append(append([]uint16{}, u...), pad...)))
		got = showJS(t, vm, `var s = `+jsString(s)+`, f = `+jsString(fill)+`;
			[s.padStart(`+itoa(target)+`, f) === `+jsString(wantStart)+`, s.padEnd(`+itoa(target)+`, f) === `+jsString(wantEnd)+`]`)
		if got != "[true,true]" {
			t.Fatalf("pad s=%q fill=%q target=%d: %s", s, fill, target, got)
		}
	}
}

func boolJSON(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// TestPolyfillScriptIsShared runs the extensions in many VMs at once: the
// compiled script is shared, so this is where a data race would show
func TestPolyfillScriptIsShared(t *testing.T) {
	done := make(chan string, 8)
	for i := 0; i < 8; i++ {
		go func() {
			vm := otto.New()
			if err := installJSExtensions(vm); err != nil {
				done <- err.Error()
				return
			}
			v, err := vm.Run(`var m = new Map(); for (var i = 0; i < 200; i++) { m.set("k" + i, i); } [3, 1, 2].sort().join() + m.size`)
			if err != nil {
				done <- err.Error()
				return
			}
			done <- v.String()
		}()
	}
	for i := 0; i < 8; i++ {
		if got := <-done; got != "1,2,3200" {
			t.Errorf("VM %d: %s", i, got)
		}
	}
}

func BenchmarkNewVMWithExtensions(b *testing.B) {
	for i := 0; i < b.N; i++ {
		vm := otto.New()
		if err := installJSExtensions(vm); err != nil {
			b.Fatal(err)
		}
	}
}
