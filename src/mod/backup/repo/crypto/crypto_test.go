package crypto

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	backup "imuslab.com/arozos/mod/backup"
)

// fastArgon keeps the tests quick.
var fastArgon = Argon2Params{Time: 1, Memory: 8 << 10, Threads: 1}

func codecs(t *testing.T) map[string]*Codec {
	t.Helper()
	plain, err := NewCodec(nil)
	if err != nil {
		t.Fatal(err)
	}
	k, err := NewMasterKey()
	if err != nil {
		t.Fatal(err)
	}
	enc, err := NewCodec(k)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]*Codec{"plain": plain, "encrypted": enc}
}

func TestSealOpen(t *testing.T) {
	text := bytes.Repeat([]byte("compressible text "), 4096)
	random := make([]byte, 70000)
	for i := range random {
		random[i] = byte(i*7919 + i>>3*31 + i>>11)
	}
	tests := []struct {
		name     string
		data     []byte
		compress bool
	}{
		{"empty", nil, true},
		{"short", []byte("hi"), true},
		{"text compressed", text, true},
		{"text stored", text, false},
		{"incompressible", random, true},
	}
	for cname, c := range codecs(t) {
		for _, tt := range tests {
			box, err := c.Seal(tt.data, tt.compress)
			if err != nil {
				t.Fatalf("%s/%s: Seal: %v", cname, tt.name, err)
			}
			if tt.name == "text compressed" && len(box) > len(text)/4 {
				t.Errorf("%s: text was not compressed: %d bytes", cname, len(box))
			}
			if len(box) > len(tt.data)+Overhead {
				t.Errorf("%s/%s: box %d bytes for %d bytes of data", cname, tt.name, len(box), len(tt.data))
			}
			got, err := c.Open(box, len(tt.data))
			if err != nil {
				t.Fatalf("%s/%s: Open: %v", cname, tt.name, err)
			}
			if !bytes.Equal(got, tt.data) {
				t.Errorf("%s/%s: round trip changed the data", cname, tt.name)
			}
			if len(tt.data) > 0 {
				if _, err := c.Open(box, len(tt.data)-1); !errors.Is(err, backup.ErrCorrupt) {
					t.Errorf("%s/%s: Open with a smaller limit = %v, want ErrCorrupt", cname, tt.name, err)
				}
			}
		}
	}
}

func TestOpenDamaged(t *testing.T) {
	for cname, c := range codecs(t) {
		box, err := c.Seal(bytes.Repeat([]byte("abc"), 1000), true)
		if err != nil {
			t.Fatal(err)
		}
		tests := map[string][]byte{
			"empty":         {},
			"truncated":     box[:len(box)/2],
			"flipped":       flip(box, len(box)-3),
			"unknown codec": nil,
		}
		if !c.Encrypted() {
			tests["unknown codec"] = append([]byte{7}, box[1:]...)
		} else {
			delete(tests, "unknown codec")
		}
		for name, b := range tests {
			_, err := c.Open(b, 1<<20)
			if err == nil {
				t.Errorf("%s/%s: Open accepted a damaged box", cname, name)
			}
			if name == "unknown codec" && !errors.Is(err, backup.ErrFormatTooNew) {
				t.Errorf("%s: unknown codec gave %v, want ErrFormatTooNew", cname, err)
			}
		}
	}
	// A box sealed with one key does not open with another.
	a, b := codecs(t)["encrypted"], codecs(t)["encrypted"]
	box, _ := a.Seal([]byte("secret"), false)
	if _, err := b.Open(box, 100); !errors.Is(err, backup.ErrCorrupt) {
		t.Errorf("another key opened the box: %v", err)
	}
}

func flip(b []byte, i int) []byte {
	c := append([]byte(nil), b...)
	c[i] ^= 0x40
	return c
}

// A small zstd frame that claims or expands to a huge size is refused
// without allocating it.
func TestDecompressionBomb(t *testing.T) {
	c := codecs(t)["plain"]
	big := make([]byte, 32<<20)
	box, err := c.Seal(big, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(box) > 1<<20 {
		t.Fatalf("zeros compressed to %d bytes", len(box))
	}
	if _, err := c.Open(box, 1<<20); !errors.Is(err, backup.ErrCorrupt) {
		t.Fatalf("Open of a bomb = %v, want ErrCorrupt", err)
	}
}

func TestIDs(t *testing.T) {
	cs := codecs(t)
	data := []byte("hello")
	p, e := cs["plain"].ID(data), cs["encrypted"].ID(data)
	if p == e {
		t.Error("an encrypted repository names blobs like a plain one")
	}
	want := "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
	if got := hexOf(p); got != want {
		t.Errorf("plain id %s, want SHA-256 %s", got, want)
	}
	if cs["encrypted"].ID(data) != e {
		t.Error("ids are not stable")
	}
}

func hexOf(b [32]byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 64)
	for i, v := range b {
		out[i*2], out[i*2+1] = digits[v>>4], digits[v&15]
	}
	return string(out)
}

func TestKeyFiles(t *testing.T) {
	k, err := NewMasterKey()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	pf, err := WrapPassphrase(k, "correct horse", fastArgon, now)
	if err != nil {
		t.Fatal(err)
	}
	rk, _ := NewRecoveryKey()
	rf, err := WrapRecovery(k, rk, now)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name   string
		file   []byte
		secret Secret
		ok     bool
	}{
		{"passphrase", pf, Secret{Passphrase: "correct horse"}, true},
		{"wrong passphrase", pf, Secret{Passphrase: "wrong"}, false},
		{"recovery", rf, Secret{Recovery: rk}, true},
		{"wrong recovery", rf, Secret{Recovery: make([]byte, 32)}, false},
		{"recovery key on a passphrase file", pf, Secret{Recovery: rk}, false},
		{"passphrase on a recovery file", rf, Secret{Passphrase: "correct horse"}, false},
	}
	for _, tt := range tests {
		f, err := ParseKeyFile(tt.file)
		if err != nil {
			t.Fatalf("%s: ParseKeyFile: %v", tt.name, err)
		}
		got, err := f.Unwrap(tt.secret)
		if tt.ok {
			if err != nil {
				t.Errorf("%s: Unwrap: %v", tt.name, err)
			} else if *got != *k {
				t.Errorf("%s: unwrapped another key", tt.name)
			}
		} else if !errors.Is(err, ErrWrongSecret) {
			t.Errorf("%s: Unwrap = %v, want ErrWrongSecret", tt.name, err)
		}
	}
}

func TestParseKeyFileRefuses(t *testing.T) {
	k, _ := NewMasterKey()
	good, err := WrapPassphrase(k, "pw", fastArgon, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	edit := func(fn func(m map[string]any)) []byte {
		var m map[string]any
		if err := json.Unmarshal(good, &m); err != nil {
			t.Fatal(err)
		}
		fn(m)
		b, _ := json.Marshal(m)
		return b
	}
	kdf := func(m map[string]any) map[string]any { return m["kdf"].(map[string]any) }
	tests := []struct {
		name  string
		file  []byte
		isNew bool
	}{
		{"not json", []byte("{"), false},
		{"huge", bytes.Repeat([]byte(" "), MaxKeyFile+1), false},
		{"hours of argon2", edit(func(m map[string]any) { kdf(m)["time"] = 1000 }), false},
		{"terabytes of memory", edit(func(m map[string]any) { kdf(m)["memory"] = int64(1) << 31 }), false},
		{"short salt", edit(func(m map[string]any) { kdf(m)["salt"] = base64.StdEncoding.EncodeToString([]byte("salt")) }), false},
		{"newer version", edit(func(m map[string]any) { m["version"] = 2 }), true},
		{"unknown kind", edit(func(m map[string]any) { m["kind"] = "fido" }), true},
		{"unknown kdf", edit(func(m map[string]any) { kdf(m)["algorithm"] = "scrypt" }), true},
		{"bad data", edit(func(m map[string]any) { m["data"] = "!!" }), false},
	}
	for _, tt := range tests {
		_, err := ParseKeyFile(tt.file)
		want := backup.ErrCorrupt
		if tt.isNew {
			want = backup.ErrFormatTooNew
		}
		if !errors.Is(err, want) {
			t.Errorf("%s: ParseKeyFile = %v, want %v", tt.name, err, want)
		}
	}
}

func TestPassphraseRules(t *testing.T) {
	k, _ := NewMasterKey()
	for _, p := range []string{"", strings.Repeat("x", MaxPassphrase+1), "bad \xff"} {
		if _, err := WrapPassphrase(k, p, fastArgon, time.Now()); err == nil {
			t.Errorf("passphrase %q was accepted", p)
		}
	}
	if _, err := WrapPassphrase(k, "ok", Argon2Params{Time: 99, Memory: 8 << 10, Threads: 1}, time.Now()); err == nil {
		t.Error("out of range argon2id settings were accepted")
	}
}

func TestRecoveryKit(t *testing.T) {
	key, _ := NewRecoveryKey()
	kit := RecoveryKit("3f2a9c0d8e7b6a5f4e3d2c1b0a998877", key, time.Now(), "Photos")
	tests := []struct {
		name string
		text string
		id   string
	}{
		{"kit", kit, "3f2a9c0d8e7b6a5f4e3d2c1b0a998877"},
		{"windows line ends", strings.ReplaceAll(kit, "\n", "\r\n"), "3f2a9c0d8e7b6a5f4e3d2c1b0a998877"},
		{"bare key", FormatRecoveryKey(key), ""},
		{"lower case, no dashes", strings.ToLower(strings.ReplaceAll(FormatRecoveryKey(key), "-", "")), ""},
	}
	for _, tt := range tests {
		id, got, err := ParseRecoveryKit(tt.text)
		if err != nil {
			t.Fatalf("%s: %v", tt.name, err)
		}
		if id != tt.id || !bytes.Equal(got, key) {
			t.Errorf("%s: got id %q key %x", tt.name, id, got)
		}
	}
	for _, bad := range []string{"", "Recovery key: ABCD", "hello world"} {
		if _, _, err := ParseRecoveryKit(bad); err == nil {
			t.Errorf("ParseRecoveryKit(%q) accepted it", bad)
		}
	}
	if s := FormatRecoveryKey(key); len(s) != 52+12 || strings.Count(s, "-") != 12 {
		t.Errorf("recovery key %q is not 13 groups of four", s)
	}
}

func TestMasterKeyJSON(t *testing.T) {
	k, _ := NewMasterKey()
	b, err := json.Marshal(k)
	if err != nil {
		t.Fatal(err)
	}
	var back MasterKey
	if err := json.Unmarshal(b, &back); err != nil || back != *k {
		t.Fatalf("round trip: %v", err)
	}
	if err := json.Unmarshal([]byte(`{"encrypt":"AA==","mac":"","chunker":""}`), &back); err == nil {
		t.Error("short keys were accepted")
	}
}
