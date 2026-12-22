package scan

import (
	"sort"
	"strings"
	"testing"
)

func TestCompare(t *testing.T) {
	tests := []struct {
		a, b string
		want int
	}{
		{"a", "a", 0},
		{"a", "b", -1},
		{"b", "a", 1},
		{"a", "a/b", -1},
		{"a/b", "a", 1},
		{"a/b", "a.txt", -1}, // plain string order would say the opposite
		{"a.txt", "a/b", 1},
		{"a/b/c", "a/bc", -1},
		{"A", "a", -1},
		{"x/y", "x/y", 0},
		{"x/y/z", "x/y/z/w", -1},
	}
	for _, tt := range tests {
		if got := Compare(tt.a, tt.b); got != tt.want {
			t.Errorf("Compare(%q, %q) = %d, want %d", tt.a, tt.b, got, tt.want)
		}
	}
}

// Compare must agree with the order a sorted depth-first walk produces.
func TestCompareMatchesWalkOrder(t *testing.T) {
	tree := map[string][]string{
		"":      {"a", "a.txt", "a-b", "b", "A"},
		"a":     {"b", "b.c", "x"},
		"a/b":   {"1", "2"},
		"a-b":   {"z"},
		"A":     {"q"},
		"a/b.c": nil,
	}
	isDir := map[string]bool{"a": true, "a/b": true, "a-b": true, "A": true}
	var walk func(dir string, out *[]string)
	walk = func(dir string, out *[]string) {
		names := append([]string(nil), tree[dir]...)
		sort.Strings(names)
		for _, n := range names {
			p := n
			if dir != "" {
				p = dir + "/" + n
			}
			*out = append(*out, p)
			if isDir[p] {
				walk(p, out)
			}
		}
	}
	var order []string
	walk("", &order)
	sorted := append([]string(nil), order...)
	sort.Slice(sorted, func(i, j int) bool { return Compare(sorted[i], sorted[j]) < 0 })
	if strings.Join(sorted, ",") != strings.Join(order, ",") {
		t.Fatalf("Compare order:\n%v\nwalk order:\n%v", sorted, order)
	}
}

func TestFilter(t *testing.T) {
	f, err := NewFilter([]string{
		"*.tmp",
		"node_modules/",
		"/build",
		"photos/raw",
		"**/cache/**",
		"docs/**/*.bak",
		"# a comment",
		"",
		"Thumbs.db   ",
	})
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		path  string
		isDir bool
		want  bool
	}{
		{"x.tmp", false, true},
		{"a/b/x.tmp", false, true},
		{"x.tmp.keep", false, false},
		{"node_modules", true, true},
		{"web/node_modules", true, true},
		{"node_modules", false, false}, // a file of that name is kept
		{"build", true, true},
		{"build", false, true},
		{"src/build", true, false}, // anchored at the top
		{"photos/raw", true, true},
		{"photos/raw2", true, false},
		{"old/photos/raw", true, false},
		{"cache/x", false, true},
		{"a/b/cache/x/y", false, true},
		{"a/cache", true, true},
		{"cachefile", false, false},
		{"docs/a.bak", false, true},
		{"docs/x/y/a.bak", false, true},
		{"docs/a.txt", false, false},
		{"other/a.bak", false, false},
		{"Thumbs.db", false, true},
		{"keep.txt", false, false},
	}
	for _, tt := range tests {
		if got := f.Excluded(tt.path, tt.isDir); got != tt.want {
			t.Errorf("Excluded(%q, dir=%v) = %v, want %v", tt.path, tt.isDir, got, tt.want)
		}
	}
	if len(f.Patterns()) != 7 {
		t.Errorf("Patterns() = %q", f.Patterns())
	}
}

func TestFilterNilAndEmpty(t *testing.T) {
	var f *Filter
	if f.Excluded("anything", false) || f.Patterns() != nil {
		t.Fatalf("nil filter excludes")
	}
	g, err := NewFilter(nil)
	if err != nil || g.Excluded("x", true) {
		t.Fatalf("empty filter excludes: %v", err)
	}
}

func TestFilterRejects(t *testing.T) {
	for _, p := range []string{"!keep.txt", "a//b", "[", "a/**b", "/", "a/**/**/**/**/**/b"} {
		if _, err := NewFilter([]string{p}); err == nil {
			t.Errorf("NewFilter(%q) accepted a bad pattern", p)
		}
	}
}

func TestFold(t *testing.T) {
	tests := []struct{ a, b string }{
		{"photo.jpg", "Photo.JPG"},
		{"ÄÖÜ", "äöü"},
		{"ΣΊΣΥΦΟΣ", "σίσυφος"},
		{"straße", "STRAßE"},
		{"a/B/c", "A/b/C"},
	}
	for _, tt := range tests {
		if Fold(tt.a) != Fold(tt.b) {
			t.Errorf("Fold(%q) = %q, Fold(%q) = %q, want equal", tt.a, Fold(tt.a), tt.b, Fold(tt.b))
		}
		if CompareFold(tt.a, tt.b) != 0 {
			t.Errorf("CompareFold(%q, %q) != 0", tt.a, tt.b)
		}
	}
	if Fold("plain-ascii_1.txt") != "plain-ascii_1.txt" {
		t.Errorf("Fold changed a lower-case name")
	}
	if Fold("a") == Fold("b") || CompareFold("B", "a") != 1 || CompareFold("a", "B") != -1 {
		t.Errorf("CompareFold does not order by folded names")
	}
	// Folded order keeps the walk rule: a directory before its contents.
	if CompareFold("Dir/x", "dir.txt") != -1 {
		t.Errorf("CompareFold(Dir/x, dir.txt) should put the folder first")
	}
}

func TestOrder(t *testing.T) {
	if Exact.Compare("B", "a") != -1 || Folded.Compare("B", "a") != 1 {
		t.Fatalf("Order.Compare ignores the order")
	}
	if Exact.Key("AbC") != "AbC" || Folded.Key("AbC") != "abc" {
		t.Fatalf("Order.Key wrong")
	}
	if Exact.String() != "exact" || Folded.String() != "folded" {
		t.Fatalf("Order.String wrong")
	}
}

func TestFilterCovers(t *testing.T) {
	f, err := NewFilter([]string{"cache/", "*.tmp", "/top/raw"})
	if err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]bool{
		"a/b.txt":         false,
		"a/b.tmp":         true,
		"a/cache/b.txt":   true,
		"a/cache":         false, // a file of that name is not a folder
		"top/raw":         true,
		"top/raw/x/y.txt": true,
		"sub/top/raw/x":   false,
	} {
		if got := f.Covers(p); got != want {
			t.Errorf("Covers(%q) = %v, want %v", p, got, want)
		}
	}
	var none *Filter
	if none.Covers("a/b") {
		t.Error("a nil filter covers a file")
	}
}
