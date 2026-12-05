package ocr

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidLanguageCode(t *testing.T) {
	tests := []struct {
		code string
		want bool
	}{
		{"eng", true},
		{"chi_tra", true},
		{"chi_tra_vert", true},
		{"srp_latn", true},
		{"aze_cyrl", true},
		{"", false},
		{"en", false},
		{"ENG", false},
		{"../eng", false},
		{"eng.traineddata", false},
		{"eng/x", false},
		{"chi_tra_vert_x", false},
	}
	for _, tc := range tests {
		if got := ValidLanguageCode(tc.code); got != tc.want {
			t.Errorf("ValidLanguageCode(%q) = %v, want %v", tc.code, got, tc.want)
		}
	}
	for code := range catalog {
		if !ValidLanguageCode(code) {
			t.Errorf("catalog code %q is not a valid code", code)
		}
	}
}

func TestBuiltinLanguages(t *testing.T) {
	e := NewEngine(Options{})
	want := map[string]bool{"eng": true, "chi_tra": true, "jpn": true, "deu": true}
	got := e.Languages()
	if len(got) != len(want) {
		t.Fatalf("got %d languages, want %d: %+v", len(got), len(want), got)
	}
	for _, l := range got {
		if !want[l.Code] || !l.Builtin || !l.Installed || l.Added {
			t.Errorf("unexpected language %+v", l)
		}
		if l.Name == l.Code {
			t.Errorf("language %s has no name", l.Code)
		}
		data, err := e.builtinModel(l.Code)
		if err != nil {
			t.Fatalf("builtin %s: %v", l.Code, err)
		}
		if err := ValidateModel(data); err != nil {
			t.Errorf("builtin %s invalid: %v", l.Code, err)
		}
		if int64(len(data)) != catalog[l.Code].Size {
			t.Errorf("builtin %s is %d bytes, catalog says %d", l.Code, len(data), catalog[l.Code].Size)
		}
	}
}

// fakeModel builds a model header: entries offsets, -1 for missing
func fakeModel(offsets []int64, size int) []byte {
	data := make([]byte, size)
	binary.LittleEndian.PutUint32(data, uint32(len(offsets)))
	for i, off := range offsets {
		binary.LittleEndian.PutUint64(data[4+8*i:], uint64(off))
	}
	return data
}

func modelOffsets(lstm int64) []int64 {
	offs := make([]int64, modelEntries)
	for i := range offs {
		offs[i] = -1
	}
	offs[modelLSTMEntry] = lstm
	return offs
}

func TestValidateModel(t *testing.T) {
	header := int64(4 + 8*modelEntries)
	tests := []struct {
		name string
		data []byte
		ok   bool
	}{
		{"lstm model", fakeModel(modelOffsets(header), 400), true},
		{"too short", []byte{1, 2, 3}, false},
		{"no lstm network", fakeModel(modelOffsets(-1), 400), false},
		{"offset inside header", fakeModel(modelOffsets(10), 400), false},
		{"offset past the end", fakeModel(modelOffsets(500), 400), false},
		{"text file", []byte(strings.Repeat("hello world ", 40)), false},
		{"absurd entry count", fakeModel(append(modelOffsets(header), make([]int64, 100)...), 2000), false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateModel(tc.data)
			if (err == nil) != tc.ok {
				t.Errorf("ValidateModel: %v, want ok=%v", err, tc.ok)
			}
			if err != nil && !errors.Is(err, ErrInvalidModel) {
				t.Errorf("error %v is not ErrInvalidModel", err)
			}
		})
	}
	//Offsets must not go backwards
	offs := modelOffsets(header + 50)
	offs[modelLSTMEntry+1] = header + 10
	if ValidateModel(fakeModel(offs, 400)) == nil {
		t.Errorf("descending offsets accepted")
	}
}

func TestAddAndRemoveLanguage(t *testing.T) {
	dir := t.TempDir()
	e := NewEngine(Options{DataDir: dir})
	defer e.Close()
	deu, err := e.builtinModel("deu")
	if err != nil {
		t.Fatalf("builtin: %v", err)
	}

	//A new language
	if err := e.AddLanguage("fra", bytes.NewReader(deu)); err != nil {
		t.Fatalf("AddLanguage fra: %v", err)
	}
	if !e.HasLanguage("fra") {
		t.Errorf("fra not installed after adding")
	}
	//Replacing a built in one
	if err := e.AddLanguage("eng", bytes.NewReader(deu)); err != nil {
		t.Fatalf("AddLanguage eng: %v", err)
	}
	for _, l := range e.Languages() {
		if l.Code == "eng" && (!l.Added || !l.Builtin || l.Size != int64(len(deu))) {
			t.Errorf("replaced eng listed as %+v", l)
		}
	}
	//Bad input
	if err := e.AddLanguage("fra", strings.NewReader("not a model")); !errors.Is(err, ErrInvalidModel) {
		t.Errorf("text accepted as model: %v", err)
	}
	if err := e.AddLanguage("../x", bytes.NewReader(deu)); !errors.Is(err, ErrUnknownLanguage) {
		t.Errorf("bad code accepted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "fra.traineddata.part")); !os.IsNotExist(err) {
		t.Errorf("temporary file left behind")
	}

	//Removing
	if err := e.RemoveLanguage("eng"); err != nil {
		t.Errorf("RemoveLanguage eng (replacement): %v", err)
	}
	if !e.HasLanguage("eng") {
		t.Errorf("built in eng gone after removing its replacement")
	}
	if err := e.RemoveLanguage("eng"); !errors.Is(err, ErrBuiltinLanguage) {
		t.Errorf("removing built in eng: %v", err)
	}
	if err := e.RemoveLanguage("fra"); err != nil {
		t.Errorf("RemoveLanguage fra: %v", err)
	}
	if err := e.RemoveLanguage("fra"); !errors.Is(err, ErrNotInstalled) {
		t.Errorf("removing missing fra: %v", err)
	}
	if e.HasLanguage("fra") {
		t.Errorf("fra still installed")
	}
}

func TestAddedLanguageIsUsed(t *testing.T) {
	e := NewEngine(Options{DataDir: t.TempDir()})
	defer e.Close()
	eng, _ := e.builtinModel("eng")
	//An English model under another code reads English
	if err := e.AddLanguage("ita", bytes.NewReader(eng)); err != nil {
		t.Fatalf("AddLanguage: %v", err)
	}
	img := textPicture(t, 800, 140, 40, 30, 90, "Added model works")
	res, err := e.Recognize(context.Background(), img, RecognizeOptions{Languages: []string{"ita"}})
	if err != nil {
		t.Fatalf("Recognize: %v", err)
	}
	if !strings.Contains(res.Text, "Added model works") {
		t.Errorf("text %q", res.Text)
	}
}

func TestDownloadLanguage(t *testing.T) {
	e := NewEngine(Options{DataDir: t.TempDir()})
	defer e.Close()
	deu, _ := e.builtinModel("deu")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/fra.traineddata":
			w.Write(deu)
		case "/spa.traineddata":
			w.Write([]byte("<html>not found page</html>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	e.downloadURL = srv.URL + "/"

	if err := e.DownloadLanguage(context.Background(), "fra"); err != nil {
		t.Fatalf("DownloadLanguage fra: %v", err)
	}
	if !e.HasLanguage("fra") {
		t.Errorf("fra not installed")
	}
	if err := e.DownloadLanguage(context.Background(), "spa"); !errors.Is(err, ErrInvalidModel) {
		t.Errorf("html page accepted: %v", err)
	}
	if err := e.DownloadLanguage(context.Background(), "ita"); err == nil {
		t.Errorf("404 accepted")
	}
	if err := e.DownloadLanguage(context.Background(), "xyz"); !errors.Is(err, ErrUnknownLanguage) {
		t.Errorf("code outside the catalog: %v", err)
	}
	if e.HasLanguage("spa") || e.HasLanguage("ita") {
		t.Errorf("failed downloads left a language behind")
	}
}

func TestCatalog(t *testing.T) {
	e := NewEngine(Options{DataDir: t.TempDir()})
	all := e.Catalog()
	if len(all) != len(catalog) {
		t.Errorf("catalog lists %d, want %d", len(all), len(catalog))
	}
	installed := 0
	for i, l := range all {
		if l.Installed {
			installed++
		}
		if i > 0 && all[i-1].Name > l.Name {
			t.Errorf("catalog not sorted at %s", l.Code)
		}
	}
	if installed != 4 {
		t.Errorf("%d installed in the catalog, want the 4 built in", installed)
	}
}

func TestModelFS(t *testing.T) {
	e := NewEngine(Options{DataDir: t.TempDir()})
	defer e.Close()
	fsys := modelFS{e: e}

	f, err := fsys.Open("jpn.traineddata")
	if err != nil {
		t.Fatalf("open jpn: %v", err)
	}
	info, _ := f.Stat()
	data, _ := io.ReadAll(f)
	f.Close()
	if info.Size() != int64(len(data)) || len(data) == 0 {
		t.Errorf("jpn size %d, read %d bytes", info.Size(), len(data))
	}
	if seeker, ok := f.(io.Seeker); !ok {
		t.Errorf("model file cannot seek")
	} else if pos, err := seeker.Seek(0, io.SeekEnd); err != nil || pos != info.Size() {
		t.Errorf("seek to end: %d %v", pos, err)
	}

	entries, err := fs.ReadDir(fsys, ".")
	if err != nil || len(entries) != 4 {
		t.Errorf("root lists %d entries (%v), want 4", len(entries), err)
	}
	for _, name := range []string{"../eng.traineddata", "eng", "kor.traineddata", "eng.traineddata/x", "configs/x"} {
		if _, err := fsys.Open(name); err == nil {
			t.Errorf("open %q succeeded", name)
		}
	}
}
