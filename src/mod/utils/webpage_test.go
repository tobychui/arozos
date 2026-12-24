package utils

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEscapeJSString(t *testing.T) {
	for _, value := range []string{
		`plain`, `";alert(1)//`, `</script><script>alert(1)</script>`, `'`, `\`, "line\nbreak\u2028", `陳大文 & "co"`,
	} {
		got := EscapeJSString(value)
		if strings.ContainsAny(got, "<>&'\n\u2028") {
			t.Errorf("%q: %q still holds a character that can leave the string", value, got)
		}
		back := ""
		if err := json.Unmarshal([]byte(`"`+got+`"`), &back); err != nil || back != value {
			t.Errorf("%q: reads back as %q (%v)", value, back, err)
		}
	}
}

func TestSafeRedirect(t *testing.T) {
	const host = "nas.home:8080"
	tests := []struct{ target, want string }{
		{"", ""},
		{"/", "/"},
		{"/app/wiki/?a=1#top", "/app/wiki/?a=1#top"},
		{"Photo/index.html", "Photo/index.html"},
		{"http://nas.home:8080/x", "http://nas.home:8080/x"},
		{"https://evil.example/x", ""},
		{"//evil.example/x", ""},
		{"///evil.example/x", ""},
		{`/\evil.example`, ""},
		{"javascript:alert(1)", ""},
		{"JavaScript:alert(1)", ""},
		{"java\tscript:alert(1)", ""},
		{"data:text/html,x", ""},
		{"http:alert", ""},
	}
	for _, c := range tests {
		if got := SafeRedirect(c.target, host); got != c.want {
			t.Errorf("SafeRedirect(%q) = %q, want %q", c.target, got, c.want)
		}
	}
}
