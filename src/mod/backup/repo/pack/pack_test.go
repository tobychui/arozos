package pack

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"testing"

	backup "imuslab.com/arozos/mod/backup"
)

func entry(t byte, stored, length uint32, label string) Entry {
	return Entry{Type: t, Stored: stored, Length: length, ID: sha256.Sum256([]byte(label))}
}

func TestIDs(t *testing.T) {
	id := ID(sha256.Sum256([]byte("x")))
	back, err := ParseID(id.String())
	if err != nil || back != id {
		t.Fatalf("ParseID(String()) = %v, %v", back, err)
	}
	if id.Short() != id.String()[:8] {
		t.Error("Short is not the first 8 digits")
	}
	for _, bad := range []string{"", "abc", id.String()[:63] + "G", "AB" + id.String()[2:]} {
		if _, err := ParseID(bad); err == nil {
			t.Errorf("ParseID(%q) accepted it", bad)
		}
	}
	text, _ := id.MarshalText()
	var u ID
	if err := u.UnmarshalText(text); err != nil || u != id {
		t.Errorf("text round trip: %v", err)
	}
	if !(ID{}).IsZero() || id.IsZero() {
		t.Error("IsZero is wrong")
	}
}

func TestHeaderRoundTrip(t *testing.T) {
	entries := []Entry{entry(Data, 100, 200, "a"), entry(Tree, 50, 60, "b"), entry(Data, 1, 0, "c")}
	got, err := DecodeHeader(EncodeHeader(entries))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(entries) {
		t.Fatalf("%d entries, want %d", len(got), len(entries))
	}
	for i := range got {
		if got[i] != entries[i] {
			t.Errorf("entry %d: %+v, want %+v", i, got[i], entries[i])
		}
	}
	offs := Offsets(entries)
	if offs[0] != 0 || offs[1] != 100 || offs[2] != 150 {
		t.Errorf("offsets %v", offs)
	}
	if err := Check(entries, 30, 100+50+1+30+4); err != nil {
		t.Errorf("Check: %v", err)
	}
	if err := Check(entries, 30, 100); err == nil {
		t.Error("Check accepted a wrong size")
	}
}

func TestDecodeHeaderRefuses(t *testing.T) {
	good := EncodeHeader([]Entry{entry(Data, 10, 10, "a")})
	badType := append([]byte(nil), good...)
	badType[len(headerMag)] = 9
	empty := append([]byte(nil), good...)
	binary.LittleEndian.PutUint32(empty[len(headerMag)+1:], 0)
	newer := append([]byte(nil), good...)
	newer[4] = 2
	tests := map[string]struct {
		b     []byte
		isNew bool
	}{
		"nothing":       {nil, false},
		"magic only":    {[]byte(headerMag), false},
		"wrong magic":   {append([]byte("XXXX\x01"), good[5:]...), false},
		"partial entry": {good[:len(good)-1], false},
		"bad type":      {badType, false},
		"empty blob":    {empty, false},
		"newer":         {newer, true},
	}
	for name, tt := range tests {
		_, err := DecodeHeader(tt.b)
		want := backup.ErrCorrupt
		if tt.isNew {
			want = backup.ErrFormatTooNew
		}
		if !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", name, err, want)
		}
	}
}

func TestHeaderLength(t *testing.T) {
	tests := []struct {
		name    string
		n, size int64
		ok      bool
	}{
		{"fits", 100, 500, true},
		{"whole pack", 496, 500, true},
		{"too long", 497, 500, false},
		{"zero", 0, 500, false},
		{"tiny pack", 1, 3, false},
		{"huge pack", 10, MaxPack + 1, false},
	}
	for _, tt := range tests {
		got, err := HeaderLength(Trailer(int(tt.n)), tt.size)
		if (err == nil) != tt.ok || (tt.ok && got != tt.n) {
			t.Errorf("%s: %d, %v", tt.name, got, err)
		}
	}
}

func TestIndexRoundTrip(t *testing.T) {
	recs := []Record{
		{ID: sha256.Sum256([]byte("p1")), Size: 1000, Entries: []Entry{entry(Data, 300, 500, "a"), entry(Tree, 200, 400, "b")}},
		{ID: sha256.Sum256([]byte("p2")), Size: 77, Entries: []Entry{entry(Data, 10, 10, "c")}},
	}
	got, err := DecodeIndex(EncodeIndex(recs))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != recs[0].ID || got[1].Size != 77 || got[0].Entries[1] != recs[0].Entries[1] {
		t.Fatalf("round trip: %+v", got)
	}
	if empty, err := DecodeIndex(EncodeIndex(nil)); err != nil || len(empty) != 0 {
		t.Errorf("empty index: %v, %v", empty, err)
	}
}

func TestDecodeIndexRefuses(t *testing.T) {
	rec := Record{ID: sha256.Sum256([]byte("p")), Size: 100, Entries: []Entry{entry(Data, 50, 50, "a")}}
	good := EncodeIndex([]Record{rec})
	mutate := func(off int, v uint32) []byte {
		b := append([]byte(nil), good...)
		binary.LittleEndian.PutUint32(b[off:], v)
		return b
	}
	countOff := len(indexMag) + 40
	tests := map[string][]byte{
		"no magic":            []byte("nope"),
		"cut record":          good[:len(indexMag)+10],
		"cut entries":         good[:len(good)-5],
		"count past the end":  mutate(countOff, 1000),
		"count of billions":   mutate(countOff, 1<<31),
		"zero count":          mutate(countOff, 0),
		"blobs exceed pack":   EncodeIndex([]Record{{ID: rec.ID, Size: 50, Entries: rec.Entries}}),
		"pack over 4 GiB":     EncodeIndex([]Record{{ID: rec.ID, Size: MaxPack + 1, Entries: rec.Entries}}),
		"blob of no bytes":    EncodeIndex([]Record{{ID: rec.ID, Size: 100, Entries: []Entry{entry(Data, 0, 0, "z")}}}),
		"blob of a bad type":  EncodeIndex([]Record{{ID: rec.ID, Size: 100, Entries: []Entry{entry(5, 1, 1, "z")}}}),
		"trailing half entry": append(append([]byte(nil), good...), 1, 2, 3),
	}
	for name, b := range tests {
		if _, err := DecodeIndex(b); !errors.Is(err, backup.ErrCorrupt) {
			t.Errorf("%s: %v, want ErrCorrupt", name, err)
		}
	}
	newer := append([]byte(nil), good...)
	newer[4] = 9
	if _, err := DecodeIndex(newer); !errors.Is(err, backup.ErrFormatTooNew) {
		t.Errorf("newer index: %v", err)
	}
}

// Every truncation and every single-byte change of a valid header or index
// is either refused or decodes to something self-consistent; none panics.
func TestMutations(t *testing.T) {
	hdr := EncodeHeader([]Entry{entry(Data, 10, 20, "a"), entry(Tree, 5, 5, "b")})
	idx := EncodeIndex([]Record{{ID: sha256.Sum256([]byte("p")), Size: 100, Entries: []Entry{entry(Data, 30, 30, "a"), entry(Tree, 20, 20, "b")}}})
	for _, b := range [][]byte{hdr, idx} {
		for n := 0; n <= len(b); n++ {
			DecodeHeader(b[:n])
			DecodeIndex(b[:n])
		}
		for i := range b {
			for _, v := range []byte{0, 1, 0x7f, 0x80, 0xff} {
				c := append([]byte(nil), b...)
				c[i] = v
				DecodeHeader(c)
				if recs, err := DecodeIndex(c); err == nil {
					for _, r := range recs {
						var sum uint64
						for _, e := range r.Entries {
							sum += uint64(e.Stored)
						}
						if sum >= r.Size {
							t.Fatalf("mutated index accepted with blobs larger than the pack")
						}
					}
				}
			}
		}
	}
	if !bytes.HasPrefix(idx, []byte("ABIX")) {
		t.Error("index magic")
	}
}
