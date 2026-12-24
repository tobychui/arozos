package names

import (
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// maxElement is the longest file name file systems allow: bytes on Unix,
// UTF-16 units on Windows and macOS.
const maxElement = 255

// Tagged puts tag before the extension of a file name: "a.txt" and
// " (2026-01-02)" give "a (2026-01-02).txt". The part before it is cut where
// the result would be longer than file systems allow.
func Tagged(base, tag string) string {
	stem, ext := base, ""
	// A dot far from the end is not that of an extension.
	if i := strings.LastIndexByte(base, '.'); i > 0 && len(base)-i <= 32 {
		stem, ext = base[:i], base[i:]
	}
	size := func(s string) int { return len(s) }
	if len(base) > maxElement {
		// It exists, so the names here are not measured in bytes.
		size = func(s string) int { return len(utf16.Encode([]rune(s))) }
	}
	for size(stem)+size(tag)+size(ext) > maxElement && stem != "" {
		_, n := utf8.DecodeLastRuneInString(stem)
		stem = stem[:len(stem)-n]
	}
	return stem + tag + ext
}
