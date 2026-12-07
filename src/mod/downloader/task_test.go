package downloader

import (
	"reflect"
	"testing"
)

func TestNormalizeSelection(t *testing.T) {
	files := []TorrentFile{{Path: "a.mkv", Size: 10}, {Path: "", Size: 2}, {Path: "b.srt", Size: 1}, {Path: "c.nfo", Size: 1}}
	tests := []struct {
		name string
		sel  []int
		want []int
	}{
		{"nil means all", nil, nil},
		{"every real file is all", []int{0, 2, 3}, nil},
		{"padding ignored", []int{0, 1, 2, 3}, nil},
		{"some", []int{2, 0}, []int{0, 2}},
		{"only padding is nothing", []int{1}, []int{}},
		{"duplicates", []int{3, 3}, []int{3}},
	}
	for _, tc := range tests {
		got := normalizeSelection(tc.sel, files)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %#v, want %#v", tc.name, got, tc.want)
		}
	}
}

func TestSelectedSize(t *testing.T) {
	task := &Task{Files: []TorrentFile{{Path: "a", Size: 100}, {Path: "", Size: 7}, {Path: "b", Size: 20}}}
	if got := task.selectedSize(); got != 120 {
		t.Errorf("all files: %d, want 120", got)
	}
	task.Selected = []int{2}
	if got := task.selectedSize(); got != 20 {
		t.Errorf("file 2: %d, want 20", got)
	}
}

func TestCleanSelection(t *testing.T) {
	tests := []struct {
		files   []int
		count   int
		wantErr bool
	}{
		{[]int{0, 1}, 2, false},
		{[]int{2}, 2, true},
		{[]int{-1}, 2, true},
	}
	for _, tc := range tests {
		_, err := cleanSelection(tc.files, tc.count)
		if (err != nil) != tc.wantErr {
			t.Errorf("cleanSelection(%v, %d): %v, want error %v", tc.files, tc.count, err, tc.wantErr)
		}
	}
}

func TestDisplayURL(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{"https://example.com/a", "https://example.com/a"},
		{"ftp://bob:secret@example.com/a", "ftp://bob:xxxxx@example.com/a"},
		{"sftp://bob@example.com/a", "sftp://bob@example.com/a"},
		{"magnet:?xt=urn:btih:abc&dn=x", "magnet:?xt=urn:btih:abc&dn=x"},
	}
	for _, tc := range tests {
		if got := displayURL(tc.in); got != tc.want {
			t.Errorf("displayURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestCopyTaskIsDeep(t *testing.T) {
	ok := true
	orig := &Task{
		Headers:    map[string]string{"A": "1"},
		Segments:   []Segment{{Start: 0, End: 9}},
		Files:      []TorrentFile{{Path: "x", Size: 1}},
		Selected:   []int{0},
		ChecksumOK: &ok,
	}
	c := copyTask(orig)
	c.Headers["A"] = "2"
	c.Segments[0].Done = 5
	c.Files[0].Path = "y"
	c.Selected[0] = 9
	*c.ChecksumOK = false
	if orig.Headers["A"] != "1" || orig.Segments[0].Done != 0 || orig.Files[0].Path != "x" || orig.Selected[0] != 0 || !*orig.ChecksumOK {
		t.Fatalf("copyTask shares memory with the original: %+v", orig)
	}
}

func TestCompactSegments(t *testing.T) {
	segs := []Segment{
		{Start: 100, End: 199, Done: 100},
		{Start: 0, End: 99, Done: 100},
		{Start: 200, End: 299, Done: 40},
		{Start: 300, End: 399, Done: 0},
	}
	got := compactSegments(segs, 10)
	want := []Segment{{Start: 0, End: 199, Done: 200}, {Start: 200, End: 299, Done: 40}, {Start: 300, End: 399, Done: 0}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	got = compactSegments(segs, 1)
	if len(got) != 1 || got[0].Start != 0 || got[0].End != 399 || got[0].Done != 240 {
		t.Fatalf("compacted to one: %+v", got)
	}
}

func TestSettingsClean(t *testing.T) {
	u := UserSettings{Folder: "Download", MaxActive: 99, Connections: 0, SpeedLimit: -5, AutoRetry: 50, Conflict: "weird", SeedRatio: -1, SeedHours: 1e9}.clean()
	d := DefaultUserSettings()
	if u.Folder != d.Folder || u.MaxActive != maxUserActive || u.Connections != d.Connections || u.SpeedLimit != 0 ||
		u.AutoRetry != 10 || u.Conflict != ConflictRename || u.SeedRatio != d.SeedRatio || u.SeedHours != d.SeedHours {
		t.Errorf("user settings not cleaned: %+v", u)
	}
	ratios := []struct{ in, want float64 }{
		{0, MinSeedRatio},
		{0.05, MinSeedRatio},
		{0.1, 0.1},
		{2.5, 2.5},
		{100, 100},
		{101, d.SeedRatio},
		{-1, d.SeedRatio},
	}
	for _, tc := range ratios {
		if got := (UserSettings{SeedRatio: tc.in}).clean().SeedRatio; got != tc.want {
			t.Errorf("seed ratio %v cleaned to %v, want %v", tc.in, got, tc.want)
		}
	}
	if got := (UserSettings{Folder: "user:/Videos"}).clean().Folder; got != "user:/Videos/" {
		t.Errorf("folder = %q, want a trailing slash", got)
	}
	s := ServerSettings{MaxActive: -1, MaxConnections: 500, MaxDownloadRate: -1, TorrentPort: 80}.clean()
	if s.MaxActive != DefaultServerSettings().MaxActive || s.MaxConnections != maxConnectionLimit || s.MaxDownloadRate != 0 || s.TorrentPort != defaultTorrentPort {
		t.Errorf("server settings not cleaned: %+v", s)
	}
}

func TestBurstAndLimit(t *testing.T) {
	tests := []struct {
		rate  int64
		burst int
	}{
		{0, 256 << 10},
		{1000, 256 << 10},
		{1 << 20, 1 << 20},
		{1 << 30, 16 << 20},
	}
	for _, tc := range tests {
		if got := burstOf(tc.rate); got != tc.burst {
			t.Errorf("burstOf(%d) = %d, want %d", tc.rate, got, tc.burst)
		}
	}
}
