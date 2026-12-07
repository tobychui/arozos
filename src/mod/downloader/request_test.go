package downloader

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKindOf(t *testing.T) {
	tests := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"https://example.com/a.iso", KindHTTP, false},
		{"HTTP://example.com/a.iso", KindHTTP, false},
		{"ftp://example.com/a", KindFTP, false},
		{"ftps://example.com/a", KindFTP, false},
		{"sftp://user@example.com/a", KindSFTP, false},
		{"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", KindTorrent, false},
		{"MAGNET:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", KindTorrent, false},
		{"file:///etc/passwd", "", true},
		{"javascript:alert(1)", "", true},
		{"example.com/a.iso", "", true},
		{"", "", true},
	}
	for _, tc := range tests {
		got, err := kindOf(tc.in)
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Errorf("kindOf(%q) = %q, %v; want %q, error %v", tc.in, got, err, tc.want, tc.wantErr)
		}
	}
}

func TestLooksLikeTorrentURL(t *testing.T) {
	tests := []struct {
		in   string
		want bool
	}{
		{"https://example.com/ubuntu.torrent", true},
		{"https://example.com/UBUNTU.TORRENT?key=1", true},
		{"https://example.com/torrent/file.iso", false},
		{"https://example.com/?file=a.torrent", false},
	}
	for _, tc := range tests {
		if got := looksLikeTorrentURL(tc.in); got != tc.want {
			t.Errorf("looksLikeTorrentURL(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestParseChecksum(t *testing.T) {
	md5 := strings.Repeat("a", 32)
	sha1 := strings.Repeat("b", 40)
	sha256 := strings.Repeat("c", 64)
	sha512 := strings.Repeat("d", 128)
	tests := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"", "", false},
		{"   ", "", false},
		{md5, "md5:" + md5, false},
		{strings.ToUpper(sha1), "sha1:" + sha1, false},
		{sha256, "sha256:" + sha256, false},
		{sha512, "sha512:" + sha512, false},
		{"SHA-256:" + sha256, "sha256:" + sha256, false},
		{"sha256=" + sha256, "sha256:" + sha256, false},
		{"md5: " + md5, "md5:" + md5, false},
		{"sha256:" + md5, "", true},
		{"crc32:abcd1234", "", true},
		{"abc", "", true},
		{"zz" + md5[2:], "", true},
	}
	for _, tc := range tests {
		got, err := parseChecksum(tc.in)
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Errorf("parseChecksum(%q) = %q, %v; want %q, error %v", tc.in, got, err, tc.want, tc.wantErr)
		}
	}
}

func TestChecksumFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "hello.txt")
	if err := os.WriteFile(p, []byte("hello"), 0644); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		sum  string
		want bool
	}{
		{"md5:5d41402abc4b2a76b9719d911017c592", true},
		{"sha1:aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d", true},
		{"sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", true},
		{"sha256:" + strings.Repeat("0", 64), false},
	}
	for _, tc := range tests {
		ok, _, err := checksumFile(p, tc.sum)
		if err != nil {
			t.Errorf("checksumFile(%s): %v", tc.sum, err)
			continue
		}
		if ok != tc.want {
			t.Errorf("checksumFile(%s) = %v, want %v", tc.sum, ok, tc.want)
		}
	}
}

func TestCleanHeaders(t *testing.T) {
	tests := []struct {
		name    string
		in      map[string]string
		want    map[string]string
		wantErr bool
	}{
		{"empty", nil, nil, false},
		{"canonical names", map[string]string{"referer": "https://a.example/", "x-token": " abc "}, map[string]string{"Referer": "https://a.example/", "X-Token": "abc"}, false},
		{"reserved dropped", map[string]string{"Host": "evil", "Range": "bytes=0-", "accept-encoding": "gzip", "Cookie": "a=b"}, map[string]string{"Cookie": "a=b"}, false},
		{"only reserved", map[string]string{"Host": "evil"}, nil, false},
		{"header injection", map[string]string{"Cookie": "a=b\r\nX-Evil: 1"}, nil, true},
		{"bad name", map[string]string{"Bad Name": "x"}, nil, true},
		{"blank name skipped", map[string]string{" ": "x", "Accept": "*/*"}, map[string]string{"Accept": "*/*"}, false},
	}
	for _, tc := range tests {
		got, err := cleanHeaders(tc.in)
		if (err != nil) != tc.wantErr {
			t.Errorf("%s: error %v, want error %v", tc.name, err, tc.wantErr)
			continue
		}
		if len(got) != len(tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
			continue
		}
		for k, v := range tc.want {
			if got[k] != v {
				t.Errorf("%s: header %s = %q, want %q", tc.name, k, got[k], v)
			}
		}
	}
	many := map[string]string{}
	for i := 0; i < 51; i++ {
		many["X-H"+strings.Repeat("a", i)] = "1"
	}
	if _, err := cleanHeaders(many); err == nil {
		t.Errorf("51 headers were accepted")
	}
}
