package names

import (
	"errors"
	"testing"
)

func TestValid(t *testing.T) {
	tests := []struct {
		name   string
		strict bool // valid under Strict
		loose  bool // valid when backslashes are allowed
	}{
		{"a", true, true},
		{"a/b/c.txt", true, true},
		{"..hidden", true, true},
		{"a/..b/c", true, true},
		{"with space/and.dots...", true, true},
		{`a\b`, false, true},
		{"", false, false},
		{"/abs", false, false},
		{"a/", false, false},
		{"a//b", false, false},
		{".", false, false},
		{"..", false, false},
		{"./a", false, false},
		{"a/./b", false, false},
		{"a/../b", false, false},
		{"../up", false, false},
		{"a\x00b", false, false},
	}
	loose := Rules{AllowBackslash: true}
	for _, tt := range tests {
		if got := Strict.Valid(tt.name) == nil; got != tt.strict {
			t.Errorf("Strict.Valid(%q) ok = %v, want %v", tt.name, got, tt.strict)
		}
		if got := loose.Valid(tt.name) == nil; got != tt.loose {
			t.Errorf("loose.Valid(%q) ok = %v, want %v", tt.name, got, tt.loose)
		}
	}
}

func TestValidErrorIsErrInvalid(t *testing.T) {
	if err := Strict.Valid("../x"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Valid(../x) = %v, want ErrInvalid", err)
	}
}

func TestValidDir(t *testing.T) {
	tests := []struct {
		dir string
		ok  bool
	}{
		{"", true},
		{"a", true},
		{"a/b", true},
		{"/", false},
		{"a/", false},
		{"..", false},
	}
	for _, tt := range tests {
		if got := Strict.ValidDir(tt.dir) == nil; got != tt.ok {
			t.Errorf("ValidDir(%q) ok = %v, want %v", tt.dir, got, tt.ok)
		}
	}
}

func TestListDir(t *testing.T) {
	tests := []struct {
		prefix string
		dir    string
		ok     bool
	}{
		{"", "", true},
		{"a", "", true},
		{"data/ab", "data", true},
		{"data/ab/", "data/ab", true},
		{"data/ab/c", "data/ab", true},
		{"../x", "", false},
		{"/x", "", false},
		{"a//b", "", false},
		{"a/../b/", "", false},
		{`a\b/c`, "", false},
		{"a\x00", "", false},
	}
	for _, tt := range tests {
		dir, err := ListDir(tt.prefix)
		if (err == nil) != tt.ok {
			t.Errorf("ListDir(%q) err = %v, want ok %v", tt.prefix, err, tt.ok)
			continue
		}
		if tt.ok && dir != tt.dir {
			t.Errorf("ListDir(%q) = %q, want %q", tt.prefix, dir, tt.dir)
		}
	}
}
