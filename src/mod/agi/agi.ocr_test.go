package agi

import (
	"image"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"

	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/ocr"
)

// newOCRTestVM returns a VM with the ocr lib loaded for a user with a test:/
// drive, and the folder behind that drive
func newOCRTestVM(t *testing.T, engine *ocr.Engine) (*otto.Otto, string) {
	t.Helper()
	u, dir := newFsTestUser(t)
	g := minimalGateway()
	g.Option.OCREngine = engine
	vm := otto.New()
	g.injectOCRFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm, dir
}

// writeTextPNG draws black text on white and saves it as a PNG in dir
func writeTextPNG(t *testing.T, dir string, name string, text string) {
	t.Helper()
	f, err := opentype.Parse(goregular.TTF)
	if err != nil {
		t.Fatalf("font: %v", err)
	}
	face, err := opentype.NewFace(f, &opentype.FaceOptions{Size: 40, DPI: 72})
	if err != nil {
		t.Fatalf("face: %v", err)
	}
	img := image.NewGray(image.Rect(0, 0, 900, 140))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	d := &font.Drawer{Dst: img, Src: image.Black, Face: face, Dot: fixed.P(30, 85)}
	d.DrawString(text)
	out, err := os.Create(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	if err := png.Encode(out, img); err != nil {
		t.Fatal(err)
	}
}

func TestParseOCROptions(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantLangs string
		wantMode  string
		wantTime  time.Duration
		wantLines bool
		wantErr   bool
	}{
		{name: "empty", raw: "", wantLines: true},
		{name: "empty object", raw: "{}", wantLines: true},
		{name: "plus string", raw: `{"languages":"eng+chi_tra"}`, wantLangs: "eng+chi_tra", wantLines: true},
		{name: "array", raw: `{"languages":["eng"," jpn "]}`, wantLangs: "eng,jpn", wantLines: true},
		{name: "mode lower cased", raw: `{"mode":"Sparse"}`, wantMode: "sparse", wantLines: true},
		{name: "timeout in seconds", raw: `{"timeout":1.5}`, wantTime: 1500 * time.Millisecond, wantLines: true},
		{name: "timeout capped", raw: `{"timeout":99999}`, wantTime: ocrMaxTimeoutSeconds * time.Second, wantLines: true},
		{name: "lines off", raw: `{"lines":false}`, wantLines: false},
		{name: "bad languages", raw: `{"languages":42}`, wantErr: true},
		{name: "bad confidence", raw: `{"minConfidence":120}`, wantErr: true},
		{name: "negative timeout", raw: `{"timeout":-1}`, wantErr: true},
		{name: "negative max side", raw: `{"maxSide":-5}`, wantErr: true},
		{name: "not json", raw: `{languages:`, wantErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			opt, lines, err := parseOCROptions(tc.raw)
			if (err != nil) != tc.wantErr {
				t.Fatalf("err %v, wantErr %v", err, tc.wantErr)
			}
			if tc.wantErr {
				return
			}
			if got := strings.Join(opt.Languages, ","); got != tc.wantLangs {
				t.Errorf("languages %q, want %q", got, tc.wantLangs)
			}
			if opt.Mode != tc.wantMode {
				t.Errorf("mode %q, want %q", opt.Mode, tc.wantMode)
			}
			if opt.Timeout != tc.wantTime {
				t.Errorf("timeout %v, want %v", opt.Timeout, tc.wantTime)
			}
			if lines != tc.wantLines {
				t.Errorf("lines %v, want %v", lines, tc.wantLines)
			}
		})
	}
}

func TestOCRRecognizeFromScript(t *testing.T) {
	engine := ocr.NewEngine(ocr.Options{DataDir: t.TempDir()})
	defer engine.Close()
	vm, dir := newOCRTestVM(t, engine)
	writeTextPNG(t, dir, "sign.png", "Platform 9 closed today")

	val, err := vm.Run(`
		var r = ocr.recognize("test:/sign.png", {languages: "eng"});
		JSON.stringify({text: r.text, lines: r.lines.length, w: r.width, langs: r.languages.join("+"), partial: r.partial});
	`)
	if err != nil {
		t.Fatalf("recognize threw: %v", err)
	}
	got, _ := val.ToString()
	for _, want := range []string{`"Platform 9 closed today"`, `"lines":1`, `"w":900`, `"langs":"eng"`, `"partial":false`} {
		if !strings.Contains(got, want) {
			t.Errorf("result %s lacks %s", got, want)
		}
	}

	//lines:false keeps only the text
	val, err = vm.Run(`var r2 = ocr.recognize("test:/sign.png", {lines: false}); r2.lines.length + "|" + r2.text;`)
	if err != nil {
		t.Fatalf("recognize threw: %v", err)
	}
	if got, _ := val.ToString(); got != "0|Platform 9 closed today" {
		t.Errorf("lines:false gave %q", got)
	}
}

func TestOCRErrorsAreCatchable(t *testing.T) {
	engine := ocr.NewEngine(ocr.Options{DataDir: t.TempDir()})
	defer engine.Close()
	vm, dir := newOCRTestVM(t, engine)
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("not a picture"), 0644); err != nil {
		t.Fatal(err)
	}
	writeTextPNG(t, dir, "ok.png", "fine")

	cases := []struct {
		name   string
		script string
		want   string
	}{
		{"missing file", `ocr.recognize("test:/missing.png")`, "OCRError: cannot open picture test:/missing.png"},
		{"not a picture", `ocr.recognize("test:/notes.txt")`, "OCRError: cannot open picture"},
		{"no path", `ocr.recognize("")`, "OCRError: no picture given"},
		{"another drive", `ocr.recognize("other:/x.png")`, "PermissionDenied: Path access denied: other:/x.png"},
		{"language not installed", `ocr.recognize("test:/ok.png", {languages: "kor"})`, "OCRError: language not installed"},
		{"bad language code", `ocr.recognize("test:/ok.png", {languages: ["../eng"]})`, "OCRError: unknown language"},
		{"bad mode", `ocr.recognize("test:/ok.png", {mode: "diagonal"})`, "OCRError: unknown page mode"},
		{"bad options", `ocr.recognize("test:/ok.png", {minConfidence: 500})`, "OCRError: minConfidence"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			val, err := vm.Run(`var caught = "none"; try { ` + c.script + `; } catch (e) { caught = e.name + ": " + e.message; } caught;`)
			if err != nil {
				t.Fatalf("the error escaped the try block: %v", err)
			}
			if got, _ := val.ToString(); !strings.HasPrefix(got, c.want) {
				t.Errorf("caught %q, want it to start with %q", got, c.want)
			}
		})
	}
}

func TestOCRLanguagesFromScript(t *testing.T) {
	engine := ocr.NewEngine(ocr.Options{DataDir: t.TempDir()})
	defer engine.Close()
	vm, _ := newOCRTestVM(t, engine)

	val, err := vm.Run(`ocr.languages().map(function(l){ return l.code; }).sort().join(",")`)
	if err != nil {
		t.Fatalf("languages threw: %v", err)
	}
	if got, _ := val.ToString(); got != "chi_tra,deu,eng,jpn" {
		t.Errorf("languages %q", got)
	}

	cases := []struct {
		code string
		want bool
	}{
		{"eng", true},
		{"chi_tra", true},
		{"kor", false},
		{"../eng", false},
		{"", false},
	}
	for _, c := range cases {
		val, err := vm.Run(`ocr.hasLanguage(` + strconv.Quote(c.code) + `)`)
		if err != nil {
			t.Fatalf("hasLanguage threw: %v", err)
		}
		if got, _ := val.ToBoolean(); got != c.want {
			t.Errorf("hasLanguage(%q) = %v, want %v", c.code, got, c.want)
		}
	}

	if val, _ := vm.Run(`ocr.version`); val.String() != ocr.Version() {
		t.Errorf("version %q, want %q", val.String(), ocr.Version())
	}
}

func TestOCRWithoutEngine(t *testing.T) {
	vm, dir := newOCRTestVM(t, nil)
	writeTextPNG(t, dir, "ok.png", "fine")
	val, err := vm.Run(`var caught = ""; try { ocr.recognize("test:/ok.png"); } catch (e) { caught = e.name; } caught + "|" + ocr.languages().length + "|" + ocr.hasLanguage("eng");`)
	if err != nil {
		t.Fatalf("script failed: %v", err)
	}
	if got, _ := val.ToString(); got != "OCRError|0|false" {
		t.Errorf("without an engine got %q", got)
	}
}
