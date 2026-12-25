package backend

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

func TestValidName(t *testing.T) {
	tests := []struct {
		name string
		ok   bool
	}{
		{"a", true},
		{"data/ab/abcd.pack", true},
		{"", false},
		{"/a", false},
		{"a/../b", false},
		{`a\b`, false},
		{"a" + TempMarker + "1234", false},
		{"d/x" + TempMarker + "ff/y", false},
	}
	for _, tt := range tests {
		err := ValidName(tt.name)
		if (err == nil) != tt.ok {
			t.Errorf("ValidName(%q) = %v, want ok %v", tt.name, err, tt.ok)
		}
		if err != nil && !errors.Is(err, ErrInvalidName) {
			t.Errorf("ValidName(%q) = %v, want ErrInvalidName", tt.name, err)
		}
	}
	if err := ValidDir(""); err != nil {
		t.Errorf("ValidDir(\"\") = %v", err)
	}
}

func TestCopyExact(t *testing.T) {
	tests := []struct {
		data    string
		size    int64
		wantErr error
	}{
		{"hello", 5, nil},
		{"hello", -1, nil},
		{"", 0, nil},
		{"", -1, nil},
		{"hell", 5, ErrSizeMismatch},
		{"hello!", 5, ErrSizeMismatch},
		{"hello", 0, ErrSizeMismatch},
	}
	for _, tt := range tests {
		var buf bytes.Buffer
		_, err := CopyExact(&buf, strings.NewReader(tt.data), tt.size)
		if !errors.Is(err, tt.wantErr) && !(err == nil && tt.wantErr == nil) {
			t.Errorf("CopyExact(%q, %d) = %v, want %v", tt.data, tt.size, err, tt.wantErr)
		}
		if tt.wantErr == nil && buf.String() != tt.data {
			t.Errorf("CopyExact(%q, %d) wrote %q", tt.data, tt.size, buf.String())
		}
	}
}

func TestCopyExactReaderError(t *testing.T) {
	boom := errors.New("boom")
	r := io.MultiReader(strings.NewReader("abc"), iotest.ErrReader(boom))
	if _, err := CopyExact(io.Discard, r, 10); !errors.Is(err, boom) {
		t.Fatalf("CopyExact with failing reader = %v, want boom", err)
	}
	r = io.MultiReader(strings.NewReader("abc"), iotest.ErrReader(boom))
	if _, err := CopyExact(io.Discard, r, 3); !errors.Is(err, boom) {
		t.Fatalf("CopyExact failing after the declared size = %v, want boom", err)
	}
}

func TestCheckRange(t *testing.T) {
	tests := []struct {
		size, off, length int64
		want              int64
		ok                bool
	}{
		{10, 0, -1, 10, true},
		{10, 3, 4, 4, true},
		{10, 10, 0, 0, true},
		{10, 10, -1, 0, true},
		{10, 0, 10, 10, true},
		{10, 5, 6, 0, false},
		{10, 11, -1, 0, false},
		{10, -1, 2, 0, false},
		{10, 0, -2, 0, false},
		{10, 1, 1 << 62, 0, false},
		{1 << 62, 1 << 62, 1 << 62, 0, false},
	}
	for _, tt := range tests {
		got, err := CheckRange(tt.size, tt.off, tt.length)
		if (err == nil) != tt.ok {
			t.Errorf("CheckRange(%d, %d, %d) err = %v, want ok %v", tt.size, tt.off, tt.length, err, tt.ok)
			continue
		}
		if tt.ok && got != tt.want {
			t.Errorf("CheckRange(%d, %d, %d) = %d, want %d", tt.size, tt.off, tt.length, got, tt.want)
		}
	}
}

func TestContextReader(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	r := ContextReader(ctx, strings.NewReader("abcdef"))
	buf := make([]byte, 3)
	if n, err := r.Read(buf); n != 3 || err != nil {
		t.Fatalf("first Read = %d, %v", n, err)
	}
	cancel()
	if _, err := r.Read(buf); !errors.Is(err, context.Canceled) {
		t.Fatalf("Read after cancel = %v, want context.Canceled", err)
	}
}
