package chunker

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"io"
	"testing"
	"testing/iotest"
)

// stream returns n deterministic pseudo-random bytes: SHA-256 in counter
// mode over label, so test vectors do not depend on math/rand.
func stream(label string, n int) []byte {
	out := make([]byte, 0, n+32)
	var ctr [8]byte
	for i := uint64(0); len(out) < n; i++ {
		binary.BigEndian.PutUint64(ctr[:], i)
		sum := sha256.Sum256(append([]byte(label), ctr[:]...))
		out = append(out, sum[:]...)
	}
	return out[:n]
}

func cutAll(t *testing.T, c *Cutter, r io.Reader) []int {
	t.Helper()
	k := New(c, r)
	var sizes []int
	for {
		ch, err := k.Next()
		if err == io.EOF {
			return sizes
		}
		if err != nil {
			t.Fatalf("Next: %v", err)
		}
		sizes = append(sizes, len(ch))
	}
}

func defaultCutter(t *testing.T, seed [32]byte) *Cutter {
	t.Helper()
	c, err := NewCutter(Default, NewGear(seed))
	if err != nil {
		t.Fatalf("NewCutter: %v", err)
	}
	return c
}

func TestValidate(t *testing.T) {
	tests := []struct {
		name string
		p    Params
		ok   bool
	}{
		{"default", Default, true},
		{"small", Params{Min: 64 << 10, Avg: 128 << 10, Max: 512 << 10}, true},
		{"min too small", Params{Min: 1 << 10, Avg: 1 << 20, Max: 4 << 20}, false},
		{"avg not a power of two", Params{Min: 256 << 10, Avg: 1000000, Max: 4 << 20}, false},
		{"min above avg", Params{Min: 2 << 20, Avg: 1 << 20, Max: 4 << 20}, false},
		{"avg above max", Params{Min: 256 << 10, Avg: 8 << 20, Max: 4 << 20}, false},
		{"max too large", Params{Min: 256 << 10, Avg: 1 << 20, Max: 16 << 20}, false},
		{"zero", Params{}, false},
	}
	for _, tt := range tests {
		if err := tt.p.Validate(); (err == nil) != tt.ok {
			t.Errorf("%s: Validate = %v, want ok %v", tt.name, err, tt.ok)
		}
	}
}

// TestVectors pins the gear table and the cut points, so that a change to
// the algorithm, which would stop new runs from deduplicating against old
// backups, cannot pass unnoticed.
func TestVectors(t *testing.T) {
	g := NewGear([32]byte{})
	if g[0] != 0x7f9c9e31ac8256ca || g[255] != 0xac30a0ef79cd0b6f {
		t.Fatalf("gear table changed: g[0] = %#x, g[255] = %#x", g[0], g[255])
	}
	c := defaultCutter(t, [32]byte{})
	got := cutAll(t, c, bytes.NewReader(stream("arozbackup chunker", 16<<20)))
	want := []int{1281962, 1066941, 1075597, 1440887, 1075294, 1341298, 1619082, 1223715, 1249557, 1318455, 1529463, 1370833, 1184132}
	if len(got) != len(want) {
		t.Fatalf("got %d chunks %v, want %d %v", len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("chunk %d is %d bytes, want %d (all: %v)", i, got[i], want[i], got)
		}
	}
}

func TestSizesAndAverage(t *testing.T) {
	c := defaultCutter(t, [32]byte{1})
	data := stream("sizes", 64<<20)
	sizes := cutAll(t, c, bytes.NewReader(data))
	total := 0
	for i, n := range sizes {
		total += n
		if n > Default.Max {
			t.Errorf("chunk %d is %d bytes, above max", i, n)
		}
		if n < Default.Min && i != len(sizes)-1 {
			t.Errorf("chunk %d is %d bytes, below min", i, n)
		}
	}
	if total != len(data) {
		t.Fatalf("chunks add up to %d bytes, want %d", total, len(data))
	}
	avg := total / len(sizes)
	if avg < Default.Avg/2 || avg > Default.Avg*2 {
		t.Errorf("average chunk %d bytes, want near %d", avg, Default.Avg)
	}
}

func TestReadSizesDoNotMatter(t *testing.T) {
	c := defaultCutter(t, [32]byte{2})
	data := stream("reads", 9<<20+12345)
	want := cutAll(t, c, bytes.NewReader(data))
	readers := map[string]io.Reader{
		"one byte": iotest.OneByteReader(bytes.NewReader(data)),
		"half":     iotest.HalfReader(bytes.NewReader(data)),
		"data+EOF": iotest.DataErrReader(bytes.NewReader(data)),
	}
	for name, r := range readers {
		got := cutAll(t, c, r)
		if len(got) != len(want) {
			t.Fatalf("%s: %d chunks, want %d", name, len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("%s: chunk %d is %d bytes, want %d", name, i, got[i], want[i])
			}
		}
	}
}

// An insertion near the start changes only the chunks around it.
func TestShiftResistance(t *testing.T) {
	c := defaultCutter(t, [32]byte{3})
	data := stream("shift", 24<<20)
	edited := append(append(append([]byte{}, data[:100]...), []byte("inserted text")...), data[100:]...)
	hashes := func(d []byte) map[[32]byte]bool {
		k := New(c, bytes.NewReader(d))
		out := map[[32]byte]bool{}
		for {
			ch, err := k.Next()
			if err == io.EOF {
				return out
			}
			if err != nil {
				t.Fatal(err)
			}
			out[sha256.Sum256(ch)] = true
		}
	}
	a, b := hashes(data), hashes(edited)
	shared := 0
	for h := range a {
		if b[h] {
			shared++
		}
	}
	if shared < len(a)-2 {
		t.Errorf("only %d of %d chunks survived a small insertion", shared, len(a))
	}
}

func TestSeedChangesCuts(t *testing.T) {
	data := stream("seed", 12<<20)
	a := cutAll(t, defaultCutter(t, [32]byte{}), bytes.NewReader(data))
	b := cutAll(t, defaultCutter(t, [32]byte{9}), bytes.NewReader(data))
	same := len(a) == len(b)
	for i := 0; same && i < len(a); i++ {
		same = a[i] == b[i]
	}
	if same {
		t.Error("two seeds cut the same data at the same places")
	}
}

func TestSmallAndEmpty(t *testing.T) {
	c := defaultCutter(t, [32]byte{})
	tests := []struct {
		name string
		size int
		want []int
	}{
		{"empty", 0, nil},
		{"one byte", 1, []int{1}},
		{"below min", 1000, []int{1000}},
		{"exactly min", Default.Min, []int{Default.Min}},
	}
	for _, tt := range tests {
		got := cutAll(t, c, bytes.NewReader(stream(tt.name, tt.size)))
		if len(got) != len(tt.want) {
			t.Errorf("%s: %v, want %v", tt.name, got, tt.want)
			continue
		}
		for i := range got {
			if got[i] != tt.want[i] {
				t.Errorf("%s: %v, want %v", tt.name, got, tt.want)
			}
		}
	}
}

func TestReadErrors(t *testing.T) {
	c := defaultCutter(t, [32]byte{})
	boom := errors.New("boom")
	k := New(c, iotest.ErrReader(boom))
	if _, err := k.Next(); !errors.Is(err, boom) {
		t.Fatalf("Next = %v, want boom", err)
	}
	if _, err := k.Next(); !errors.Is(err, boom) {
		t.Fatalf("second Next = %v, want boom again", err)
	}
	k.Reset(zeroReader{})
	if _, err := k.Next(); !errors.Is(err, io.ErrNoProgress) {
		t.Fatalf("Next on a reader that never progresses = %v, want ErrNoProgress", err)
	}
	k.Reset(bytes.NewReader([]byte("abc")))
	if ch, err := k.Next(); err != nil || string(ch) != "abc" {
		t.Fatalf("after Reset: %q, %v", ch, err)
	}
}

type zeroReader struct{}

func (zeroReader) Read([]byte) (int, error) { return 0, nil }
