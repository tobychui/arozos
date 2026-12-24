package names

import (
	"runtime"
	"strings"
	"unicode/utf8"
)

/*
	Names from disk

	On Linux and other Unix systems a file name is any row of bytes without
	"/" and NUL. Two kinds of names do not fit the rules of this package:
	those with a backslash, and those that are not UTF-8, such as Big5 names
	unpacked from an old archive. JSON would turn every such byte into the
	same replacement character, so two names could become one.

	Escape gives each of these bytes the private use character U+F000 plus
	the byte, as WSL and Cygwin do on Windows disks: "\" is U+F05C. The
	characters used this way are themselves escaped, byte by byte, when a
	name on disk really has them, so Unescape always gives back the exact
	name Escape was given.

	Windows names are UTF-16. A name there may hold half of a surrogate pair,
	which Go hands over as three bytes that are not UTF-8; only those are
	escaped. Every other character is left alone, so a mirror of a Linux
	folder on a Windows disk keeps its placeholders, and they become the
	original bytes again when it is copied back.
*/

// FromOS turns a file name (or a path separated by slashes) as the disks of
// this system hold it into a valid name.
func FromOS(s string) string {
	if runtime.GOOS == "windows" {
		return escapeHalves(s)
	}
	return Escape(s)
}

// ToOS turns a name back into the one on disk. ok is false when this system
// cannot hold a file that would come back under the same name.
func ToOS(s string) (name string, ok bool) {
	if runtime.GOOS == "windows" {
		return unescapeHalves(s), true
	}
	return Unescape(s)
}

// escapeHalves escapes the bytes that are not UTF-8.
func escapeHalves(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); {
		r, n := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && n <= 1 {
			b.WriteRune(escapeBase + rune(s[i]))
			i++
			continue
		}
		b.WriteString(s[i : i+n])
		i += n
	}
	return b.String()
}

// unescapeHalves turns the three placeholders of half a surrogate pair
// (bytes ED, A0 to BF, 80 to BF) back into these bytes.
func unescapeHalves(s string) string {
	if !strings.ContainsRune(s, escapeBase+0xED) {
		return s
	}
	rs := []rune(s)
	var b strings.Builder
	for i := 0; i < len(rs); i++ {
		if rs[i] == escapeBase+0xED && i+2 < len(rs) &&
			rs[i+1] >= escapeBase+0xA0 && rs[i+1] <= escapeBase+0xBF &&
			rs[i+2] >= escapeBase+0x80 && rs[i+2] <= escapeBase+0xBF {
			for _, r := range rs[i : i+3] {
				b.WriteByte(byte(r - escapeBase))
			}
			i += 2
			continue
		}
		b.WriteRune(rs[i])
	}
	return b.String()
}

const escapeBase = 0xF000

// escaped reports whether r stands for a byte.
func escaped(r rune) bool {
	return r == escapeBase+'\\' || r >= escapeBase+0x80 && r <= escapeBase+0xFF
}

// Escape turns a file name (or a slash-separated path) as a Unix disk holds
// it into one that is valid UTF-8 without backslashes.
func Escape(s string) string {
	i := 0
	for i < len(s) {
		r, n := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && n <= 1 || r == '\\' || escaped(r) {
			break
		}
		i += n
	}
	if i == len(s) {
		return s
	}
	var b strings.Builder
	b.WriteString(s[:i])
	for i < len(s) {
		r, n := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && n <= 1 || r == '\\' || escaped(r) {
			for _, c := range []byte(s[i : i+n]) {
				b.WriteRune(escapeBase + rune(c))
			}
		} else {
			b.WriteString(s[i : i+n])
		}
		i += n
	}
	return b.String()
}

// Unescape turns a name back into the one on disk. ok is false for a name
// Escape cannot have made, such as one from a Windows disk that spells an
// ordinary letter with these characters: stored under the result, it would
// come back as another name.
func Unescape(s string) (name string, ok bool) {
	if strings.IndexFunc(s, escaped) < 0 {
		return s, true
	}
	var b strings.Builder
	for _, r := range s {
		if escaped(r) {
			b.WriteByte(byte(r - escapeBase))
		} else {
			b.WriteRune(r)
		}
	}
	name = b.String()
	return name, Escape(name) == s
}
