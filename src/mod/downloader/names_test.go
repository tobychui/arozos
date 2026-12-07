package downloader

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSanitizeName(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{"report.pdf", "report.pdf"},
		{"a/b\\c:d*e?f\"g<h>i|j", "a_b_c_d_e_f_g_h_i_j"},
		{"  spaced name.txt  ", "spaced name.txt"},
		{"trailing dots...", "trailing dots"},
		{"", "download"},
		{"..", "download"},
		{".", "download"},
		{"ctrl\x00\x1fchars\x7f.bin", "ctrlchars.bin"},
		{"evil\u202Egnp.exe", "evilgnp.exe"},
		{"CON", "_CON"},
		{"con.txt", "_con.txt"},
		{"LPT1.log", "_LPT1.log"},
		{"CONSOLE.txt", "CONSOLE.txt"},
		{"bad\xffutf8", "bad_utf8"},
	}
	for _, tc := range tests {
		if got := sanitizeName(tc.in); got != tc.want {
			t.Errorf("sanitizeName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSanitizeNameLength(t *testing.T) {
	long := strings.Repeat("\u6f22", 100) + ".mkv" //300 bytes of CJK
	got := sanitizeName(long)
	if len(got) > maxNameBytes {
		t.Fatalf("name is %d bytes, want at most %d", len(got), maxNameBytes)
	}
	if !utf8.ValidString(got) {
		t.Fatalf("name %q is not valid UTF-8", got)
	}
	if !strings.HasSuffix(got, ".mkv") {
		t.Fatalf("name %q lost its extension", got)
	}
}

func TestNumberedName(t *testing.T) {
	tests := []struct {
		name string
		n    int
		want string
	}{
		{"file.zip", 1, "file (1).zip"},
		{"backup.tar.gz", 2, "backup (2).tar.gz"},
		{"README", 3, "README (3)"},
		{".bashrc", 1, ".bashrc (1)"},
	}
	for _, tc := range tests {
		if got := numberedName(tc.name, tc.n); got != tc.want {
			t.Errorf("numberedName(%q, %d) = %q, want %q", tc.name, tc.n, got, tc.want)
		}
	}
}

func TestNameFromURL(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{"https://example.com/files/ubuntu.iso", "ubuntu.iso"},
		{"https://example.com/files/my%20file.txt?x=1", "my file.txt"},
		{"https://example.com/", ""},
		{"https://example.com", ""},
		{"ftp://host/dir/archive.7z", "archive.7z"},
	}
	for _, tc := range tests {
		if got := nameFromURL(tc.in); got != tc.want {
			t.Errorf("nameFromURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestNameFromResponse(t *testing.T) {
	resp := func(final string, header map[string]string) *http.Response {
		u, _ := url.Parse(final)
		r := &http.Response{Header: http.Header{}, Request: &http.Request{URL: u}}
		for k, v := range header {
			r.Header.Set(k, v)
		}
		return r
	}
	tests := []struct {
		name     string
		resp     *http.Response
		original string
		want     string
	}{
		{"content disposition", resp("https://cdn.example.com/x/12345", map[string]string{"Content-Disposition": `attachment; filename="Annual Report.pdf"`}), "https://example.com/get", "Annual Report.pdf"},
		{"utf-8 content disposition", resp("https://cdn.example.com/x", map[string]string{"Content-Disposition": `attachment; filename*=UTF-8''%E5%A0%B1%E5%91%8A.txt`}), "https://example.com/get", "\u5831\u544a.txt"},
		{"no path traversal", resp("https://cdn.example.com/x", map[string]string{"Content-Disposition": `attachment; filename="../../etc/passwd"`}), "https://example.com/get", "passwd"},
		{"backslash path", resp("https://cdn.example.com/x", map[string]string{"Content-Disposition": `attachment; filename="..\\temp\\evil.exe"`}), "https://example.com/get", "evil.exe"},
		{"final url after redirect", resp("https://mirror.example.com/pub/tool-1.2.tar.gz", nil), "https://example.com/latest", "tool-1.2.tar.gz"},
		{"extension from type", resp("https://example.com/page", map[string]string{"Content-Type": "text/html; charset=utf-8"}), "https://example.com/page", "page.html"},
		{"octet stream adds nothing", resp("https://example.com/blob", map[string]string{"Content-Type": "application/octet-stream"}), "https://example.com/blob", "blob"},
		{"nothing at all", resp("https://example.com/", nil), "https://example.com/", "download"},
	}
	for _, tc := range tests {
		if got := nameFromResponse(tc.resp, tc.original); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestSplitExt(t *testing.T) {
	tests := []struct {
		in, stem, ext string
	}{
		{"a.txt", "a", ".txt"},
		{"a.tar.xz", "a", ".tar.xz"},
		{"a.TAR.GZ", "a", ".TAR.GZ"},
		{"noext", "noext", ""},
		{"v1.2.zip", "v1.2", ".zip"},
	}
	for _, tc := range tests {
		stem, ext := splitExt(tc.in)
		if stem != tc.stem || ext != tc.ext {
			t.Errorf("splitExt(%q) = %q, %q; want %q, %q", tc.in, stem, ext, tc.stem, tc.ext)
		}
	}
}
