// Copied from src/mod/agi/agi.strings.go, which runs in ArozOS itself. Keep
// the two in step: the playground must count string positions as the server does.

package playground

import (
	"math"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/robertkrimen/otto"
)

/*
	String position fixes

	JavaScript counts string positions in UTF-16 code units. Otto, the
	interpreter behind AGI, keeps strings as UTF-8 and three of its
	String.prototype functions mix the two:

	- indexOf(search, from) cuts the string at byte "from" and returns
	  that byte offset plus a character count,
	- lastIndexOf(search, from) cuts it at byte "from" too,
	- search(regexp) returns the byte offset of the match.

	On ASCII text bytes and characters are the same, so nothing shows; on
	text with accents or CJK characters the answers drift. A loop such as
	`while ((nl = text.indexOf("\n", pos)) >= 0)` then cuts lines in the
	wrong places. installStringFixes replaces the three functions in a VM
	with versions that count UTF-16 code units like every other position in
	Otto (length, charAt, indexOf without a start, RegExp exec's index).
*/

// installStringFixes swaps the faulty String.prototype functions of a VM
// for UTF-16 correct ones. The properties keep their attributes, so they
// stay non-enumerable like the originals. c is the VM's position cache,
// which the polyfills share (installJSExtensions in agi.polyfill.go).
func installStringFixes(vm *otto.Otto, c *stringPosCache) error {
	proto, err := vm.Object("String.prototype")
	if err != nil {
		return err
	}
	if err := proto.Set("indexOf", func(call otto.FunctionCall) otto.Value {
		return stringIndexOf(call, c)
	}); err != nil {
		return err
	}
	if err := proto.Set("lastIndexOf", func(call otto.FunctionCall) otto.Value {
		return stringLastIndexOf(call, c)
	}); err != nil {
		return err
	}
	script, err := searchHelperScript()
	if err != nil {
		return err
	}
	helper, err := vm.Run(script)
	if err != nil {
		return err
	}
	return proto.Set("search", func(call otto.FunctionCall) otto.Value {
		return stringSearch(call, helper)
	})
}

// searchHelper does the work of search() in JavaScript on top of RegExp
// exec, whose index is already counted correctly. As the standard says, it
// ignores the expression's lastIndex and global flag and leaves lastIndex
// as it was. It hands an exception back instead of throwing it, so the
// native caller can rethrow the very same value: an invalid pattern throws
// what the RegExp constructor throws.
const searchHelper = `(function (s, regexp) {
	try {
		var re = (regexp instanceof RegExp) ? regexp : new RegExp(regexp);
		var saved = re.lastIndex;
		re.lastIndex = 0;
		var match;
		try {
			match = re.exec(s);
		} finally {
			re.lastIndex = saved;
		}
		return { index: match === null ? -1 : match.index };
	} catch (e) {
		return { error: e };
	}
})`

var searchHelperCompiled struct {
	once   sync.Once
	script *otto.Script
	err    error
}

// searchHelperScript compiles searchHelper once for every VM
func searchHelperScript() (*otto.Script, error) {
	searchHelperCompiled.once.Do(func() {
		searchHelperCompiled.script, searchHelperCompiled.err = otto.New().Compile("searchHelper", searchHelper)
	})
	return searchHelperCompiled.script, searchHelperCompiled.err
}

// stringSearch is String.prototype.search(regexp). It is native so that it
// can refuse null and undefined: Otto hands a JavaScript function the
// global object in their place.
func stringSearch(call otto.FunctionCall, helper otto.Value) otto.Value {
	s := stringThis(call, "search")
	res, err := helper.Call(otto.UndefinedValue(), s, call.Argument(0))
	if err != nil {
		panic(call.Otto.MakeCustomError("Error", err.Error()))
	}
	obj := res.Object()
	if thrown, _ := obj.Get("error"); !thrown.IsUndefined() {
		panic(thrown)
	}
	index, _ := obj.Get("index")
	return index
}

// stringThis returns the string a String.prototype function was called on
func stringThis(call otto.FunctionCall, name string) string {
	if call.This.IsUndefined() || call.This.IsNull() {
		panic(call.Otto.MakeTypeError("String.prototype." + name + " called on null or undefined"))
	}
	return call.This.String()
}

// stringIndexOf is String.prototype.indexOf(searchString, position)
func stringIndexOf(call otto.FunctionCall, c *stringPosCache) otto.Value {
	s := stringThis(call, "indexOf")
	search := call.Argument(0).String()
	pos := 0
	if len(call.ArgumentList) > 1 {
		pos = toPosition(call.Argument(1), 0)
	}
	v, _ := otto.ToValue(c.indexOf(s, search, pos))
	return v
}

// stringLastIndexOf is String.prototype.lastIndexOf(searchString, position)
func stringLastIndexOf(call otto.FunctionCall, c *stringPosCache) otto.Value {
	s := stringThis(call, "lastIndexOf")
	search := call.Argument(0).String()
	//A missing or NaN position means "from the end"
	pos := math.MaxInt32
	if len(call.ArgumentList) > 1 {
		pos = toPosition(call.Argument(1), math.MaxInt32)
	}
	v, _ := otto.ToValue(c.lastIndexOf(s, search, pos))
	return v
}

// toPosition is ToInteger for a string position, clamped to the int32
// range (no JavaScript string is longer). NaN gives ifNaN.
func toPosition(v otto.Value, ifNaN int) int {
	f, err := v.ToFloat()
	if err != nil || math.IsNaN(f) {
		return ifNaN
	}
	if f >= math.MaxInt32 {
		return math.MaxInt32
	}
	if f <= math.MinInt32 {
		return math.MinInt32
	}
	return int(f) //truncates toward zero, as ToInteger does
}

// utf16Units is how many UTF-16 code units a rune takes. Invalid UTF-8
// bytes decode to U+FFFD, one unit, as Otto's own conversion counts them.
func utf16Units(r rune) int {
	if r >= 0x10000 {
		return 2
	}
	return 1
}

// utf16Len is the length of s in UTF-16 code units
func utf16Len(s string) int {
	n := 0
	for i := 0; i < len(s); {
		if s[i] < utf8.RuneSelf {
			n++
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		n += utf16Units(r)
		i += size
	}
	return n
}

// isASCII reports whether every byte of s is ASCII
func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

/*
stringPosCache remembers, for the last string a VM searched, whether it
is all ASCII and one rune boundary whose UTF-16 position is known.

Scripts call indexOf(search, pos) in loops over one string. Without the
cache every call would walk from the start of the string to pos, which
makes a loop over a large text quadratic. With it, ASCII text maps a
position to a byte offset directly, and other text walks on from where
the previous call stopped. Comparing the string with the cached one is
cheap: Go's string comparison returns at once when both share the same
bytes, which is the case when a script searches the same variable again.

One cache belongs to one VM. The mutex is only a guard: a VM runs one
script on one goroutine at a time.
*/
type stringPosCache struct {
	mu    sync.Mutex
	s     string
	ascii bool
	b, u  int // byte offset b of s is UTF-16 position u, on a rune boundary
}

// use makes s the cached string
func (c *stringPosCache) use(s string) {
	if len(c.s) == len(s) && c.s == s {
		return
	}
	c.s = s
	c.ascii = isASCII(s)
	c.b, c.u = 0, 0
}

// byteAt finds the first rune boundary of s whose UTF-16 position is at or
// after pos. It returns its byte offset and UTF-16 position. The position is
// pos itself unless pos falls inside a surrogate pair (then pos+1) or lies
// past the end (then the length of s). Call it with c.mu held.
func (c *stringPosCache) byteAt(s string, pos int) (int, int) {
	c.use(s)
	if c.ascii {
		if pos > len(s) {
			return len(s), len(s)
		}
		return pos, pos
	}
	b, u := 0, 0
	if c.u <= pos {
		b, u = c.b, c.u
	}
	for b < len(s) && u < pos {
		if s[b] < utf8.RuneSelf {
			b++
			u++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[b:])
		b += size
		u += utf16Units(r)
	}
	c.b, c.u = b, u
	return b, u
}

// remember records that byte offset b of the cached string is UTF-16
// position u, so the next search can start from there
func (c *stringPosCache) remember(b, u int) {
	if !c.ascii {
		c.b, c.u = b, u
	}
}

// indexOf is the first UTF-16 position at or after pos where search starts
// in s, or -1
func (c *stringPosCache) indexOf(s string, search string, pos int) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if pos < 0 {
		pos = 0
	}
	b, u := c.byteAt(s, pos)
	if u < pos {
		//pos is past the end: only the empty string is found, at the end
		if search == "" {
			return u
		}
		return -1
	}
	if search == "" {
		return pos
	}
	j := strings.Index(s[b:], search)
	if j < 0 {
		return -1
	}
	if c.ascii {
		return b + j
	}
	found := u + utf16Len(s[b:b+j])
	c.remember(b+j, found)
	return found
}

// lastIndexOf is the last UTF-16 position at or before pos where search
// starts in s, or -1
func (c *stringPosCache) lastIndexOf(s string, search string, pos int) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if pos < 0 {
		pos = 0
	}
	b, u := c.byteAt(s, pos)
	if search == "" {
		//The empty string is found at pos itself, or at the end before it
		if u < pos {
			return u
		}
		return pos
	}
	if u > pos {
		//pos is the second half of a surrogate pair: the last place a match
		//can start at or before it is the start of that character
		_, size := utf8.DecodeLastRuneInString(s[:b])
		b -= size
		u -= 2
	}
	end := b + len(search)
	if end > len(s) {
		end = len(s)
	}
	j := strings.LastIndex(s[:end], search)
	if j < 0 {
		return -1
	}
	if c.ascii {
		return j
	}
	//j <= b: count back from the known position rather than from the start
	found := u - utf16Len(s[j:b])
	c.remember(j, found)
	return found
}
