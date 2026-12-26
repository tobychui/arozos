package mirror

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/guard"
	"imuslab.com/arozos/mod/backup/scan"
)

var hashA = strings.Repeat("a", 64)

func sampleEntries() []Entry {
	t0 := time.Unix(1700000000, 123456789)
	return []Entry{
		{Path: "a", Size: 1, ModTime: t0, Hash: hashA, Entropy: 4.56, Checked: time.Unix(1700000100, 0)},
		{Path: "a/b", Size: 0, ModTime: t0, Entropy: -1},
		{Path: "a.txt", Size: 5, ModTime: t0, Hash: hashA, Entropy: 7.99, Gone: time.Unix(1700000200, 0)},
		{Path: "b (2026-01-02).txt", Size: 9, ModTime: t0, Entropy: -1, Kept: true},
		{Path: "z", Size: 3, ModTime: t0, Hash: hashA, Entropy: 0, Damaged: true},
	}
}

func writeList(t *testing.T, entries []Entry, order scan.Order) []byte {
	t.Helper()
	var b bytes.Buffer
	w, err := newListWriter(&b, listHeader{Format: listFormat, Run: "r", Created: time.Unix(1, 0).UTC(), Precision: int64(time.Second)}, true, order)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if err := w.Add(e); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func readAll(data []byte) ([]Entry, *listReader, error) {
	lr, err := newListReader(bytes.NewReader(data), listFormat)
	if err != nil {
		return nil, nil, err
	}
	var out []Entry
	for {
		e, err := lr.Next()
		if err == io.EOF {
			return out, lr, nil
		}
		if err != nil {
			return out, lr, err
		}
		out = append(out, e)
	}
}

func TestHashListRoundTrip(t *testing.T) {
	in := sampleEntries()
	got, lr, err := readAll(writeList(t, in, scan.Exact))
	if err != nil {
		t.Fatal(err)
	}
	if lr.order != scan.Exact || lr.header.Precision != int64(time.Second) || lr.header.Run != "r" {
		t.Fatalf("header = %+v", lr.header)
	}
	if len(got) != len(in) {
		t.Fatalf("read %d entries, wrote %d", len(got), len(in))
	}
	for i := range in {
		w, g := in[i], got[i]
		if g.Path != w.Path || g.Size != w.Size || !g.ModTime.Equal(w.ModTime) || g.Hash != w.Hash ||
			g.Kept != w.Kept || g.Damaged != w.Damaged || !g.Checked.Equal(w.Checked) || !g.Gone.Equal(w.Gone) {
			t.Errorf("entry %d = %+v, want %+v", i, g, w)
		}
		if (w.Entropy < 0) != (g.Entropy < 0) || (w.Entropy >= 0 && abs(g.Entropy-w.Entropy) > 0.006) {
			t.Errorf("entry %d entropy = %v, want %v", i, g.Entropy, w.Entropy)
		}
	}
}

func abs(f float64) float64 {
	if f < 0 {
		return -f
	}
	return f
}

func TestHashListWriterOrder(t *testing.T) {
	var b bytes.Buffer
	w, _ := newListWriter(&b, listHeader{Format: listFormat}, true, scan.Exact)
	if err := w.Add(Entry{Path: "b"}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"a", "b"} {
		if err := w.Add(Entry{Path: p}); err == nil {
			t.Errorf("Add(%q) after b accepted", p)
		}
	}
	f, _ := newListWriter(&b, listHeader{Format: listFormat}, true, scan.Folded)
	f.Add(Entry{Path: "B"})
	if err := f.Add(Entry{Path: "b"}); err == nil {
		t.Errorf("folded list accepted two spellings of one name")
	}
}

// gz compresses lines into a list as an attacker could write it.
func gz(lines ...string) []byte {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	w.Write([]byte(strings.Join(lines, "\n") + "\n"))
	w.Close()
	return b.Bytes()
}

const goodHeader = `{"format":"arozbackup-hashlist","version":1,"order":"exact","run":"r","created":"2026-01-01T00:00:00Z"}`

func TestHashListRejects(t *testing.T) {
	entry := `{"p":"a","s":1,"m":5}`
	tests := []struct {
		name string
		data []byte
		too  bool // ErrFormatTooNew instead of ErrCorrupt
	}{
		{"not gzip", []byte("plain text"), false},
		{"empty", gz(""), false},
		{"other format", gz(`{"format":"x","version":1,"order":"exact"}`, `{"end":true,"n":0}`), false},
		{"journal read as list", gz(`{"format":"arozbackup-journal","version":1}`, `{"end":true,"n":0}`), false},
		{"newer version", gz(`{"format":"arozbackup-hashlist","version":2,"order":"exact"}`), true},
		{"version 0", gz(`{"format":"arozbackup-hashlist","version":0,"order":"exact"}`), false},
		{"no order", gz(`{"format":"arozbackup-hashlist","version":1}`), false},
		{"bad order", gz(`{"format":"arozbackup-hashlist","version":1,"order":"random"}`), false},
		{"bad precision", gz(`{"format":"arozbackup-hashlist","version":1,"order":"exact","precision":-1}`), false},
		{"no trailer", gz(goodHeader, entry), false},
		{"count mismatch", gz(goodHeader, entry, `{"end":true,"n":2}`), false},
		{"data after trailer", gz(goodHeader, entry, `{"end":true,"n":1}`, entry), false},
		{"out of order", gz(goodHeader, `{"p":"b","s":1,"m":5}`, `{"p":"a","s":1,"m":5}`, `{"end":true,"n":2}`), false},
		{"duplicate", gz(goodHeader, entry, entry, `{"end":true,"n":2}`), false},
		{"dot dot", gz(goodHeader, `{"p":"../x","s":1,"m":5}`, `{"end":true,"n":1}`), false},
		{"absolute", gz(goodHeader, `{"p":"/abs/x","s":1,"m":5}`, `{"end":true,"n":1}`), false},
		{"backslash", gz(goodHeader, `{"p":"a\\b","s":1,"m":5}`, `{"end":true,"n":1}`), false},
		{"meta path", gz(goodHeader, `{"p":".arozbackup/manifest.json","s":1,"m":5}`, `{"end":true,"n":1}`), false},
		{"meta path other case", gz(goodHeader, `{"p":".AROZBACKUP/x","s":1,"m":5}`, `{"end":true,"n":1}`), false},
		{"negative size", gz(goodHeader, `{"p":"a","s":-1,"m":5}`, `{"end":true,"n":1}`), false},
		{"bad hash", gz(goodHeader, `{"p":"a","s":1,"m":5,"h":"xyz"}`, `{"end":true,"n":1}`), false},
		{"upper-case hash", gz(goodHeader, `{"p":"a","s":1,"m":5,"h":"`+strings.Repeat("A", 64)+`"}`, `{"end":true,"n":1}`), false},
		{"entropy too high", gz(goodHeader, `{"p":"a","s":1,"m":5,"e":801}`, `{"end":true,"n":1}`), false},
		{"negative time", gz(goodHeader, `{"p":"a","s":1,"m":5,"c":-4}`, `{"end":true,"n":1}`), false},
		{"wrong type", gz(goodHeader, `{"p":"a","s":"big","m":5}`, `{"end":true,"n":1}`), false},
		{"line too long", gz(goodHeader, `{"p":"`+strings.Repeat("x", maxLine)+`","s":1,"m":5}`, `{"end":true,"n":1}`), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, _, err := readAll(tt.data)
			want := backup.ErrCorrupt
			if tt.too {
				want = backup.ErrFormatTooNew
			}
			if !errors.Is(err, want) {
				t.Fatalf("read = %v, want %v", err, want)
			}
		})
	}
}

func TestHashListTruncated(t *testing.T) {
	data := writeList(t, sampleEntries(), scan.Exact)
	for cut := 1; cut < len(data); cut += 7 {
		if _, _, err := readAll(data[:cut]); err == nil {
			t.Fatalf("a list cut to %d of %d bytes read without error", cut, len(data))
		}
	}
}

func TestCursor(t *testing.T) {
	data := writeList(t, sampleEntries(), scan.Exact)
	lr, err := newListReader(bytes.NewReader(data), listFormat)
	if err != nil {
		t.Fatal(err)
	}
	c := &cursor{r: lr, order: scan.Exact}
	asks := []struct {
		path string
		want bool
	}{
		{"0", false},
		{"a", true},
		{"a", true}, // asked again
		{"a.txt", true},
		{"b", false},
		{"z", true},
		{"zz", false},
	}
	for _, a := range asks {
		if _, ok := c.find(a.path); ok != a.want {
			t.Errorf("find(%q) = %v, want %v", a.path, ok, a.want)
		}
	}
}

func TestCursorFolded(t *testing.T) {
	entries := []Entry{{Path: "Alpha", Entropy: -1}, {Path: "beta/Gamma", Entropy: -1}}
	lr, err := newListReader(bytes.NewReader(writeList(t, entries, scan.Folded)), listFormat)
	if err != nil {
		t.Fatal(err)
	}
	c := &cursor{r: lr, order: scan.Folded}
	if e, ok := c.find("ALPHA"); !ok || e.Path != "Alpha" {
		t.Fatalf("find(ALPHA) = %+v, %v", e, ok)
	}
	if _, ok := c.find("Beta/gamma"); !ok {
		t.Fatalf("find(Beta/gamma) failed")
	}
}

func TestWriteMerged(t *testing.T) {
	spoolData := writeList(t, []Entry{
		{Path: "a", Entropy: -1}, {Path: "c", Entropy: -1}, {Path: "e", Entropy: -1},
	}, scan.Exact)
	spool, err := newListReader(bytes.NewReader(spoolData), listFormat)
	if err != nil {
		t.Fatal(err)
	}
	results := []Entry{{Path: "b", Entropy: -1}, {Path: "c", Size: 9, Entropy: -1}, {Path: "f", Entropy: -1}}
	var out bytes.Buffer
	if err := writeMerged(&out, spool, results, scan.Exact, time.Second, "run", time.Unix(5, 0)); err != nil {
		t.Fatal(err)
	}
	got, _, err := readAll(out.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, e := range got {
		paths = append(paths, e.Path)
	}
	if strings.Join(paths, ",") != "a,b,c,e,f" || got[2].Size != 9 {
		t.Fatalf("merged = %+v", got)
	}
}

func TestSettingsValidate(t *testing.T) {
	ok := []Settings{
		DefaultSettings(ModeMirror),
		DefaultSettings(ModeSync),
		{Mode: ModeSync, Deletion: DeleteKeepDays, KeepDays: 30, Overwrite: OverwriteKeepBoth, RecycleDays: 0, RehashDays: 90, Exclude: []string{"*.tmp"}},
	}
	for _, s := range ok {
		if err := s.Validate(); err != nil {
			t.Errorf("Validate(%+v) = %v", s, err)
		}
	}
	bad := []Settings{
		{Mode: "copy", Deletion: DeleteFollow, Overwrite: OverwriteReplace},
		{Mode: ModeMirror, Deletion: DeleteKeep, Overwrite: OverwriteReplace},
		{Mode: ModeMirror, Deletion: DeleteFollow, Overwrite: OverwriteKeepBoth},
		{Mode: ModeSync, Deletion: "never", Overwrite: OverwriteReplace},
		{Mode: ModeSync, Deletion: DeleteKeepDays, KeepDays: 0, Overwrite: OverwriteReplace},
		{Mode: ModeSync, Deletion: DeleteKeep, KeepDays: 3, Overwrite: OverwriteReplace},
		{Mode: ModeSync, Deletion: DeleteKeep, Overwrite: "merge"},
		{Mode: ModeSync, Deletion: DeleteKeep, Overwrite: OverwriteReplace, RecycleDays: -1},
		{Mode: ModeSync, Deletion: DeleteKeep, Overwrite: OverwriteReplace, RehashDays: MaxDays + 1},
		{Mode: ModeSync, Deletion: DeleteKeep, Overwrite: OverwriteReplace, Exclude: []string{"!negated"}},
		{Mode: ModeSync, Deletion: DeleteKeep, Overwrite: OverwriteReplace, Exclude: []string{strings.Repeat("x", maxExcludeLength+1)}},
	}
	for _, s := range bad {
		if err := s.Validate(); err == nil {
			t.Errorf("Validate(%+v) accepted bad settings", s)
		}
	}
	if DefaultSettings(ModeSync).Deletion != DeleteKeep || DefaultSettings(ModeMirror).RecycleDays != 30 {
		t.Errorf("unexpected defaults")
	}
}

func TestSameTime(t *testing.T) {
	t0 := time.Date(2026, 3, 29, 1, 0, 0, 0, time.UTC)
	tests := []struct {
		d    time.Duration
		prec time.Duration
		want bool
	}{
		{0, 0, true},
		{time.Nanosecond, 0, false},
		{900 * time.Nanosecond, time.Microsecond, true},
		{1500 * time.Millisecond, 2 * time.Second, true},
		{3 * time.Second, 2 * time.Second, false},
		{time.Hour, 2 * time.Second, true}, // FAT across a daylight saving change
		{time.Hour + time.Second, 2 * time.Second, true},
		{time.Hour, time.Millisecond, false},
		{2 * time.Hour, 2 * time.Second, false},
	}
	for _, tt := range tests {
		if got := sameTime(t0, t0.Add(tt.d), tt.prec); got != tt.want {
			t.Errorf("sameTime(+%v, prec %v) = %v, want %v", tt.d, tt.prec, got, tt.want)
		}
		if got := sameTime(t0.Add(tt.d), t0, tt.prec); got != tt.want {
			t.Errorf("sameTime(-%v, prec %v) = %v, want %v", tt.d, tt.prec, got, tt.want)
		}
	}
}

func TestRuleSet(t *testing.T) {
	var s ruleSet
	s |= ruleBit(guard.RuleScrambled)
	if !s.has(guard.RuleScrambled) || s.has(guard.RuleMassDelete) || ruleBit("unknown") != 0 {
		t.Fatalf("ruleSet broken: %b", s)
	}
}
