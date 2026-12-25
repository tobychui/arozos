package names

import (
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

func TestTagged(t *testing.T) {
	const tag = " (2026-01-02)"
	for _, c := range [][2]string{
		{"a.txt", "a (2026-01-02).txt"},
		{"README", "README (2026-01-02)"},
		{".bashrc", ".bashrc (2026-01-02)"},
		{"a.tar.gz", "a.tar (2026-01-02).gz"},
		{"v1." + strings.Repeat("x", 40), "v1." + strings.Repeat("x", 40) + " (2026-01-02)"},
		{strings.Repeat("n", 251) + ".mp4", strings.Repeat("n", 238) + " (2026-01-02).mp4"},
		{strings.Repeat("字", 84) + ".md", strings.Repeat("字", 79) + " (2026-01-02).md"},
	} {
		got := Tagged(c[0], tag)
		if got != c[1] {
			t.Errorf("Tagged(%.30q) = %q, want %q", c[0], got, c[1])
		}
		if len(got) > maxElement || !utf8.ValidString(got) {
			t.Errorf("%q has %d bytes", got, len(got))
		}
	}
	// Longer in bytes than Unix allows: such a name comes from Windows.
	got := Tagged(strings.Repeat("字", 250)+".md", tag)
	if n := len(utf16.Encode([]rune(got))); n != maxElement || !strings.HasSuffix(got, tag+".md") {
		t.Errorf("%d units: %q", n, got)
	}
}
