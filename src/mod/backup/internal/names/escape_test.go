package names

import (
	"math/rand"
	"testing"
	"unicode/utf8"
)

func TestEscape(t *testing.T) {
	for in, want := range map[string]string{
		"":                "",
		"photo.jpg":       "photo.jpg",
		"名前/a b.txt":      "名前/a b.txt",
		"a\\b.txt":        "a\uf05cb.txt",
		"..\\..\\up":      "..\uf05c..\uf05cup",
		"caf\xe9.jpg":     "caf\uf0e9.jpg",
		"caf\xe8.jpg":     "caf\uf0e8.jpg",
		"\xa7\xda.txt":    "\uf0a7\uf0da.txt", // Big5
		"box\uf05c.txt":   "box\uf0ef\uf081\uf09c.txt",
		"icon\uf0a1":      "icon\uf0ef\uf082\uf0a1",
		"other\uf001.txt": "other\uf001.txt", // not used by the scheme
		"\ufffd.txt":      "\ufffd.txt",      // a real replacement character
	} {
		got := Escape(in)
		if got != want {
			t.Errorf("Escape(%q) = %q, want %q", in, got, want)
		}
		if back, ok := Unescape(got); back != in || !ok {
			t.Errorf("Unescape(%q) = %q, %v, want %q", got, back, ok, in)
		}
	}
}

// Every name comes back as it was, and stays apart from every other name.
func TestEscapeRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	pieces := []string{"a", ".", "\\", "\xe9", "\xc3", "\xa9", "é", "名", "\uf05c", "\uf0c3", "\uf0a9", "\xef", "\x81", "\x9c", "\U0001F600", "\xf0\x9f"}
	from := map[string]string{}
	for i := 0; i < 200000; i++ {
		s := ""
		for n := rng.Intn(7); n >= 0; n-- {
			s += pieces[rng.Intn(len(pieces))]
		}
		e := Escape(s)
		if other, seen := from[e]; seen && other != s {
			t.Fatalf("%q and %q both became %q", s, other, e)
		}
		from[e] = s
		if back, ok := Unescape(e); back != s || !ok {
			t.Fatalf("Unescape(Escape(%q)) = %q, %v", s, back, ok)
		}
		if !utf8.ValidString(e) || Valid("x"+e) != nil {
			t.Fatalf("Escape(%q) = %q is not a valid name", s, e)
		}
	}
}

func TestUnescapeRefusesOtherSpellings(t *testing.T) {
	// "é" spelled as its two bytes would come back as a plain "é".
	if name, ok := Unescape("\uf0c3\uf0a9"); ok {
		t.Errorf("accepted, as %q", name)
	}
	if _, ok := Unescape("\uf0c3x"); !ok {
		t.Error("refused a name Escape makes")
	}
}

// Half of a surrogate pair in a Windows name comes back; placeholders of
// other bytes stay as they are there.
func TestEscapeHalves(t *testing.T) {
	for in, want := range map[string]string{
		"a.txt":              "a.txt",
		"a\uf05cb\uf0e9.txt": "a\uf05cb\uf0e9.txt",
		"x\xed\xa0\x80y.txt": "x\uf0ed\uf0a0\uf080y.txt",
		"\xed\xbf\xbf\uf0e9": "\uf0ed\uf0bf\uf0bf\uf0e9",
		"\uf0ed\uf0e9":       "\uf0ed\uf0e9",
	} {
		got := escapeHalves(in)
		if got != want || !utf8.ValidString(got) {
			t.Errorf("escapeHalves(%q) = %q, want %q", in, got, want)
		}
		if back := unescapeHalves(got); back != in {
			t.Errorf("unescapeHalves(%q) = %q, want %q", got, back, in)
		}
	}
}
