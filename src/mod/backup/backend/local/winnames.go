package local

import "strings"

// windowsElemOK reports whether one path element can be stored as a normal
// file or folder name on Windows. It refuses the characters Windows forbids,
// a trailing dot or space (which Windows silently drops, so two names would
// meet), and the reserved device names (CON, NUL, COM1, ...), which would open
// a device instead of a file. It is a plain function so it can be tested on
// every system.
func windowsElemOK(elem string) bool {
	if elem == "" || strings.HasSuffix(elem, ".") || strings.HasSuffix(elem, " ") {
		return false
	}
	for _, c := range elem {
		if c < 32 || strings.ContainsRune(`<>:"/\|?*`, c) {
			return false
		}
	}
	base := elem
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	base = strings.ToUpper(strings.TrimRight(base, " "))
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return false
	}
	if r := []rune(base); len(r) == 4 && (string(r[:3]) == "COM" || string(r[:3]) == "LPT") {
		last := r[3]
		// COM1-9 and LPT1-9, and the superscript digits 1, 2, 3 Windows also reserves.
		if (last >= '1' && last <= '9') || last == 0xB9 || last == 0xB2 || last == 0xB3 {
			return false
		}
	}
	return true
}
