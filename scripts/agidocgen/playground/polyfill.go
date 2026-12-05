// Copied from src/mod/agi/agi.polyfill.go, which runs in ArozOS itself. Keep
// the two in step: the playground must offer the built-ins the server does.

package playground

import (
	_ "embed"
	"math"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/robertkrimen/otto"
	"golang.org/x/text/unicode/norm"
)

/*
	Polyfills

	Otto implements ECMAScript 5. agi.polyfill.js adds the built-ins of later
	editions that need no new syntax (Map, Set, Array.from, Object.assign,
	String.prototype.padStart, ...) and replaces the Otto built-ins that give
	wrong answers (startsWith, Number.isNaN, the unstable sort). New syntax
	such as let, arrow functions or classes cannot be added this way: Otto's
	parser rejects it before any script runs.

	The script is compiled once per process and run in every VM. The
	functions below are the parts written in Go, handed to it as "native":
	string functions that take a UTF-16 position (they share the position
	cache of agi.strings.go), Math functions that need float64 bits
	(hypot, fround, an exact log10), Unicode normalization, the stable sort
	and object numbering for the Map and Set keys.
*/

//go:embed agi.polyfill.js
var polyfillSource string

var polyfillCompiled struct {
	once   sync.Once
	script *otto.Script
	err    error
}

// polyfillScript compiles agi.polyfill.js once. A compiled script is only
// read when it runs, so every VM can share it.
func polyfillScript() (*otto.Script, error) {
	polyfillCompiled.once.Do(func() {
		polyfillCompiled.script, polyfillCompiled.err = otto.New().Compile("agi.polyfill.js", polyfillSource)
	})
	return polyfillCompiled.script, polyfillCompiled.err
}

// installJSExtensions brings a VM closer to current JavaScript: the string
// position fixes of agi.strings.go, then the polyfills. Both share one
// position cache.
func installJSExtensions(vm *otto.Otto) error {
	c := &stringPosCache{}
	if err := installStringFixes(vm, c); err != nil {
		return err
	}
	return installPolyfills(vm, c)
}

// installPolyfills runs agi.polyfill.js in vm with its Go helpers
func installPolyfills(vm *otto.Otto, c *stringPosCache) error {
	script, err := polyfillScript()
	if err != nil {
		return err
	}
	install, err := vm.Run(script)
	if err != nil {
		return err
	}
	native, err := vm.Object("({})")
	if err != nil {
		return err
	}
	ids := &objectIDs{ids: map[otto.Value]int{}}
	natives := map[string]func(otto.FunctionCall) otto.Value{
		"objectId": ids.id,
		"startsWith": func(call otto.FunctionCall) otto.Value {
			return stringStartsWith(call, c)
		},
		"endsWith": func(call otto.FunctionCall) otto.Value {
			return stringEndsWith(call, c)
		},
		"codePointAt": func(call otto.FunctionCall) otto.Value {
			return stringCodePointAt(call, c)
		},
		"repeat": stringRepeat,
		"padStart": func(call otto.FunctionCall) otto.Value {
			return stringPad(call, "padStart", true)
		},
		"padEnd": func(call otto.FunctionCall) otto.Value {
			return stringPad(call, "padEnd", false)
		},
		"normalize":  stringNormalize,
		"stableSort": stableSort,
		"log10":      mathFunc(log10),
		"fround":     mathFunc(func(x float64) float64 { return float64(float32(x)) }),
		"hypot":      mathHypot,
	}
	for name, fn := range natives {
		if err := native.Set(name, fn); err != nil {
			return err
		}
	}
	_, err = install.Call(otto.UndefinedValue(), native)
	return err
}

// maxStringUnits is the longest string V8 builds, in UTF-16 code units.
// repeat and padStart / padEnd refuse to build longer ones, as browsers do.
const maxStringUnits = 1<<29 - 24

func ottoBool(b bool) otto.Value {
	if b {
		return otto.TrueValue()
	}
	return otto.FalseValue()
}

func ottoInt(n int) otto.Value {
	v, _ := otto.ToValue(n)
	return v
}

func ottoString(s string) otto.Value {
	v, _ := otto.ToValue(s)
	return v
}

// searchArgument is the search string of startsWith / endsWith, which must
// not be a regular expression
func searchArgument(call otto.FunctionCall, name string) string {
	v := call.Argument(0)
	if v.Class() == "RegExp" {
		panic(call.Otto.MakeTypeError("First argument to String.prototype." + name + " must not be a regular expression"))
	}
	return v.String()
}

// stringStartsWith is String.prototype.startsWith(search, position)
func stringStartsWith(call otto.FunctionCall, c *stringPosCache) otto.Value {
	s := stringThis(call, "startsWith")
	search := searchArgument(call, "startsWith")
	pos := 0
	if len(call.ArgumentList) > 1 {
		pos = toPosition(call.Argument(1), 0)
	}
	if pos < 0 {
		pos = 0
	}
	c.mu.Lock()
	b, u := c.byteAt(s, pos)
	c.mu.Unlock()
	if u > pos {
		//pos is the second half of a surrogate pair, where no UTF-8 string starts
		return ottoBool(search == "")
	}
	return ottoBool(strings.HasPrefix(s[b:], search))
}

// stringEndsWith is String.prototype.endsWith(search, endPosition)
func stringEndsWith(call otto.FunctionCall, c *stringPosCache) otto.Value {
	s := stringThis(call, "endsWith")
	search := searchArgument(call, "endsWith")
	end := math.MaxInt32
	if len(call.ArgumentList) > 1 && !call.Argument(1).IsUndefined() {
		end = toPosition(call.Argument(1), 0)
	}
	if end < 0 {
		end = 0
	}
	c.mu.Lock()
	b, u := c.byteAt(s, end)
	c.mu.Unlock()
	if u > end {
		//end cuts a surrogate pair in half, where no UTF-8 string ends
		return ottoBool(search == "")
	}
	return ottoBool(strings.HasSuffix(s[:b], search))
}

// stringCodePointAt is String.prototype.codePointAt(position)
func stringCodePointAt(call otto.FunctionCall, c *stringPosCache) otto.Value {
	s := stringThis(call, "codePointAt")
	pos := toPosition(call.Argument(0), 0)
	if pos < 0 {
		return otto.UndefinedValue()
	}
	c.mu.Lock()
	b, u := c.byteAt(s, pos)
	c.mu.Unlock()
	if u > pos {
		//pos is the second half of a surrogate pair: that half alone
		r, _ := utf8.DecodeLastRuneInString(s[:b])
		return ottoInt(0xDC00 + int(r-0x10000)&0x3FF)
	}
	if u < pos || b >= len(s) {
		return otto.UndefinedValue()
	}
	r, _ := utf8.DecodeRuneInString(s[b:])
	return ottoInt(int(r))
}

// countArgument is ToIntegerOrInfinity of a count or length argument
func countArgument(v otto.Value) float64 {
	f, err := v.ToFloat()
	if err != nil || math.IsNaN(f) {
		return 0
	}
	return math.Trunc(f)
}

// stringRepeat is String.prototype.repeat(count)
func stringRepeat(call otto.FunctionCall) otto.Value {
	s := stringThis(call, "repeat")
	n := countArgument(call.Argument(0))
	if n < 0 || math.IsInf(n, 1) {
		panic(call.Otto.MakeRangeError("Invalid count value: " + call.Argument(0).String()))
	}
	if n == 0 || s == "" {
		return ottoString("")
	}
	if float64(utf16Len(s))*n > maxStringUnits {
		panic(call.Otto.MakeRangeError("Invalid string length"))
	}
	return ottoString(strings.Repeat(s, int(n)))
}

// stringPad is String.prototype.padStart / padEnd(maxLength, fillString)
func stringPad(call otto.FunctionCall, name string, atStart bool) otto.Value {
	s := stringThis(call, name)
	target := countArgument(call.Argument(0))
	length := utf16Len(s)
	if target <= float64(length) {
		return ottoString(s)
	}
	fill := " "
	if len(call.ArgumentList) > 1 && !call.Argument(1).IsUndefined() {
		fill = call.Argument(1).String()
	}
	if fill == "" {
		return ottoString(s)
	}
	if target > maxStringUnits {
		panic(call.Otto.MakeRangeError("Invalid string length"))
	}
	pad := fillUnits(fill, int(target)-length)
	if atStart {
		return ottoString(pad + s)
	}
	return ottoString(s + pad)
}

// fillUnits repeats fill to exactly n UTF-16 code units. A character the
// end cuts in half becomes U+FFFD, as a lone surrogate does in Otto.
func fillUnits(fill string, n int) string {
	if isASCII(fill) {
		return strings.Repeat(fill, n/len(fill)+1)[:n]
	}
	var b strings.Builder
	for n > 0 {
		for _, r := range fill {
			w := utf16Units(r)
			if w > n {
				b.WriteRune(utf8.RuneError)
				return b.String()
			}
			b.WriteRune(r)
			n -= w
			if n == 0 {
				break
			}
		}
	}
	return b.String()
}

// stringNormalize is String.prototype.normalize(form)
func stringNormalize(call otto.FunctionCall) otto.Value {
	s := stringThis(call, "normalize")
	form := "NFC"
	if len(call.ArgumentList) > 0 && !call.Argument(0).IsUndefined() {
		form = call.Argument(0).String()
	}
	var f norm.Form
	switch form {
	case "NFC":
		f = norm.NFC
	case "NFD":
		f = norm.NFD
	case "NFKC":
		f = norm.NFKC
	case "NFKD":
		f = norm.NFKD
	default:
		panic(call.Otto.MakeRangeError("The normalization form should be one of NFC, NFD, NFKC, NFKD."))
	}
	return ottoString(f.String(s))
}

// mathFunc turns a float64 function into a Math method of one argument
func mathFunc(f func(float64) float64) func(otto.FunctionCall) otto.Value {
	return func(call otto.FunctionCall) otto.Value {
		x, err := call.Argument(0).ToFloat()
		if err != nil {
			x = math.NaN()
		}
		v, _ := otto.ToValue(f(x))
		return v
	}
}

// log10 is math.Log10, exact for powers of ten: Go computes it as
// log2(x) * log10(2), which gives 14.999999999999998 for 1e15 where
// browsers give 15
func log10(x float64) float64 {
	r := math.Log10(x)
	if n := math.Round(r); n != r && math.Abs(r-n) < 1e-9 && math.Pow10(int(n)) == x {
		return n
	}
	return r
}

// mathHypot is Math.hypot(...values): an infinite value wins over NaN, and
// the sum is scaled by the largest value so that squares cannot overflow
func mathHypot(call otto.FunctionCall) otto.Value {
	values := make([]float64, len(call.ArgumentList))
	largest := 0.0
	hasNaN := false
	for i, a := range call.ArgumentList {
		x, err := a.ToFloat()
		if err != nil {
			x = math.NaN()
		}
		values[i] = x
		switch {
		case math.IsInf(x, 0):
			v, _ := otto.ToValue(math.Inf(1))
			return v
		case math.IsNaN(x):
			hasNaN = true
		case math.Abs(x) > largest:
			largest = math.Abs(x)
		}
	}
	result := 0.0
	switch {
	case hasNaN:
		result = math.NaN()
	case largest > 0:
		sum := 0.0
		for _, x := range values {
			q := x / largest
			sum += q * q
		}
		result = largest * math.Sqrt(sum)
	}
	v, _ := otto.ToValue(result)
	return v
}

// sortAbort stops mergeSort when a compare function throws
type sortAbort struct{}

/*
stableSort sorts the first length items of a JavaScript array (or array
like object) in place with a stable sort, for Array.prototype.sort:
stableSort(array, length, compare, keys). With a compare function it calls
it for every comparison; without one it orders the items as strings, taken
from keys when given. It returns undefined once sorted, and true, with the
array untouched, when an item is undefined or missing or cannot be turned
into a string: the script then sorts those cases itself. If the compare
function throws, it stops, leaves the array as it was and returns
[message, a, b], a and b being the two items it was comparing, so that the
script can call the function again and throw what it throws (Value.Call
keeps only the message).
*/
func stableSort(call otto.FunctionCall) otto.Value {
	arr := call.Argument(0).Object()
	length, _ := call.Argument(1).ToInteger()
	compare := call.Argument(2)
	if arr == nil {
		return otto.TrueValue()
	}
	//Grown as read, not made length long: an array like object may claim
	//a length of 2^53 - 1 and hold nothing
	items := make([]otto.Value, 0, min(length, 1024))
	for i := int64(0); i < length; i++ {
		v, err := arr.Get(strconv.FormatInt(i, 10))
		if err != nil || v.IsUndefined() {
			return otto.TrueValue()
		}
		items = append(items, v)
	}

	if !compare.IsFunction() {
		keys := make([]string, len(items))
		given := call.Argument(3).Object()
		for i, v := range items {
			var err error
			if given != nil {
				v, err = given.Get(strconv.Itoa(i))
			}
			if err == nil {
				keys[i], err = v.ToString()
			}
			if err != nil {
				return otto.TrueValue()
			}
		}
		order := make([]int, len(items))
		for i := range order {
			order[i] = i
		}
		mergeSort(order, func(a, b int) bool {
			return lessUTF16(keys[a], keys[b])
		})
		sorted := make([]otto.Value, len(items))
		for i, k := range order {
			sorted[i] = items[k]
		}
		setArrayValues(arr, sorted)
		return otto.UndefinedValue()
	}

	var failure error
	var pair [2]otto.Value
	func() {
		defer func() {
			if r := recover(); r != nil {
				if _, ok := r.(sortAbort); !ok {
					panic(r) //an interrupt, not the compare function
				}
			}
		}()
		mergeSort(items, func(a, b otto.Value) bool {
			r, err := compare.Call(otto.UndefinedValue(), a, b)
			var f float64
			if err == nil {
				f, err = r.ToFloat()
			}
			if err != nil {
				failure = err
				pair = [2]otto.Value{a, b}
				panic(sortAbort{})
			}
			return f < 0 //NaN counts as equal
		})
	}()
	if failure != nil {
		v, err := call.Otto.ToValue([]interface{}{failure.Error(), pair[0], pair[1]})
		if err != nil {
			return ottoString(failure.Error())
		}
		return v
	}
	setArrayValues(arr, items)
	return otto.UndefinedValue()
}

/*
mergeSort sorts s with a stable merge sort. Calls of less cost far more
than moving items (each runs a JavaScript function), so it keeps their
number low: about n log2 n for items in random order, fewer than
sort.SliceStable or Otto's quicksort make, n - 1 for items already in
order, and, as Timsort does, it gallops through long stretches won by one
side of a merge, which makes reversed, partly sorted and few-valued input
cheap too.
*/
func mergeSort[T any](s []T, less func(a, b T) bool) {
	if len(s) > 1 {
		mergeSortWith(s, make([]T, len(s)/2+1), less)
	}
}

// minGallop is how many items in a row one side of a merge must win before
// the rest of its run is found by an exponential search, Timsort's value
const minGallop = 7

func mergeSortWith[T any](s, buf []T, less func(a, b T) bool) {
	n := len(s)
	if n <= 8 {
		//Binary insertion sort, after the items equal to x to stay stable
		for i := 1; i < n; i++ {
			x := s[i]
			if !less(x, s[i-1]) {
				continue
			}
			lo, hi := 0, i-1
			for lo < hi {
				mid := (lo + hi) / 2
				if less(x, s[mid]) {
					hi = mid
				} else {
					lo = mid + 1
				}
			}
			copy(s[lo+1:i+1], s[lo:i])
			s[lo] = x
		}
		return
	}
	mid := n / 2
	mergeSortWith(s[:mid], buf, less)
	mergeSortWith(s[mid:], buf, less)
	if !less(s[mid], s[mid-1]) {
		return //the halves are already in order
	}
	//Merge the left half, copied to buf, with the right half still in place.
	//Ties go to the left, which keeps the sort stable.
	left := buf[:mid]
	copy(left, s[:mid])
	i, j, k := 0, mid, 0
	winsLeft, winsRight := 0, 0
	for i < mid && j < n {
		if less(s[j], left[i]) {
			s[k] = s[j]
			j++
			winsRight++
			winsLeft = 0
		} else {
			s[k] = left[i]
			i++
			winsLeft++
			winsRight = 0
		}
		k++
		if i == mid || j == n {
			break
		}
		if winsLeft >= minGallop {
			key := s[j]
			c := gallop(mid-i, func(x int) bool { return less(key, left[i+x]) })
			k += copy(s[k:], left[i:i+c])
			i += c
			winsLeft = 0
		} else if winsRight >= minGallop {
			key := left[i]
			c := gallop(n-j, func(x int) bool { return !less(s[j+x], key) })
			k += copy(s[k:], s[j:j+c])
			j += c
			winsRight = 0
		}
	}
	copy(s[k:], left[i:])
}

// gallop returns the first x in [0, n) for which pred is true, or n, pred
// being false and then true: it checks 0, 1, 3, 7, ... and then searches
// between the last two
func gallop(n int, pred func(int) bool) int {
	lo, bound := 0, 1
	for bound <= n && !pred(bound-1) {
		lo = bound
		bound *= 2
	}
	hi := n
	if bound <= n {
		hi = bound - 1
	}
	for lo < hi {
		mid := (lo + hi) / 2
		if pred(mid) {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	return lo
}

// setArrayValues writes values over the first elements of a JavaScript array
func setArrayValues(arr *otto.Object, values []otto.Value) {
	for i, v := range values {
		_ = arr.Set(strconv.Itoa(i), v)
	}
}

// lessUTF16 orders strings by their UTF-16 code units, as JavaScript
// compares them: a character outside the Basic Multilingual Plane sorts by
// its surrogates, before U+E000 to U+FFFF, where Go's byte order puts it
// after them
func lessUTF16(a, b string) bool {
	i := 0
	for i < len(a) && i < len(b) && a[i] == b[i] {
		i++
	}
	if i == len(a) || i == len(b) {
		return len(a) < len(b)
	}
	for i > 0 && !utf8.RuneStart(a[i]) {
		i--
	}
	ra, _ := utf8.DecodeRuneInString(a[i:])
	rb, _ := utf8.DecodeRuneInString(b[i:])
	return utf16Order(ra) < utf16Order(rb)
}

// utf16Order is a rune's first two UTF-16 code units as one number
func utf16Order(r rune) int64 {
	if r < 0x10000 {
		return int64(r) << 16
	}
	r -= 0x10000
	return int64(0xD800+(r>>10))<<16 | int64(0xDC00+(r&0x3FF))
}

/*
objectIDs numbers the objects a VM uses as Map, Set, WeakMap and WeakSet
keys, so that the polyfills can keep them in a plain dictionary. An
otto.Value holding an object compares equal to another exactly when both
are the same object, so it can key a Go map. The numbers live as long as
the VM, like the objects they name.
*/
type objectIDs struct {
	mu  sync.Mutex
	ids map[otto.Value]int
}

func (o *objectIDs) id(call otto.FunctionCall) otto.Value {
	v := call.Argument(0)
	if !v.IsObject() {
		panic(call.Otto.MakeTypeError("objectId needs an object"))
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	id, ok := o.ids[v]
	if !ok {
		id = len(o.ids) + 1
		o.ids[v] = id
	}
	return ottoInt(id)
}
