package appstore

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The stores in these tests are made up for them, not copied from a real store

const noteApp = `name: note-pad
services:
  web:
    image: example/note-pad:1.2
    ports:
      - target: 80
        published: "8080"
    volumes:
      - type: bind
        source: /DATA/AppData/note-pad
        target: /data
  db:
    image: example/database:9
x-casaos:
  id: com.example.NotePad
  main: web
  architectures: [amd64, arm64]
  title:
    en_US: Note Pad
    zh_TW: 記事本
  tagline:
    en_US: Write things down
  description:
    en_US: A place for notes.
  category: Productivity
  developer: Example
  author: Tester
  version: 1.10
  icon: icon.png
  screenshot_link:
    - https://cdn.example.com/store/Apps/NotePad/shot.png
    - https://example.com/elsewhere.png
  tips:
    custom: Second tip
    before_install:
      en_US: First tip
  website: https://example.com/
  repo: javascript:alert(1)
  update_at: "2026-12-01"
`

// makeZip builds a zip from pairs of name and content
func makeZip(t *testing.T, files ...string) []byte {
	t.Helper()
	var buffer bytes.Buffer
	archive := zip.NewWriter(&buffer)
	for i := 0; i+1 < len(files); i += 2 {
		w, err := archive.Create(files[i])
		if err != nil {
			t.Fatalf("create %s: %v", files[i], err)
		}
		if _, err := w.Write([]byte(files[i+1])); err != nil {
			t.Fatalf("write %s: %v", files[i], err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buffer.Bytes()
}

// writeZip saves a zip made of pairs of name and content
func writeZip(t *testing.T, files ...string) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "store.zip")
	if err := os.WriteFile(file, makeZip(t, files...), 0644); err != nil {
		t.Fatalf("write zip: %v", err)
	}
	return file
}

// simpleApp is a small compose file with the given x-casaos lines
func simpleApp(name string, block string) string {
	return "name: " + name + "\nservices:\n  app:\n    image: example/" + name + "\nx-casaos:\n  title: " + name + "\n" + block
}

func TestReadCatalogue(t *testing.T) {
	file := writeZip(t,
		"My-Store-main/README.md", "hello",
		"My-Store-main/store-config.json", `{"version":2,"name":{"en_US":"My Store","zh_TW":"我的商店"},"maintainer":"Tester"}`,
		"My-Store-main/Apps/NotePad/docker-compose.yml", noteApp,
		"My-Store-main/Apps/NotePad/icon.png", "png",
		"My-Store-main/Apps/Broken/docker-compose.yml", "services: [",
		"My-Store-main/Apps/Plain/docker-compose.yml", "services:\n  a:\n    image: b\n",
		"My-Store-main/Apps/Empty/readme.txt", "no compose file",
	)
	catalogue, err := ReadCatalogue(file)
	if err != nil {
		t.Fatalf("ReadCatalogue: %v", err)
	}
	if got := catalogue.Name.In("zh-tw"); got != "我的商店" {
		t.Errorf("store name = %q", got)
	}
	if catalogue.Maintainer != "Tester" || catalogue.root != "My-Store-main/" {
		t.Errorf("maintainer %q, root %q", catalogue.Maintainer, catalogue.root)
	}
	if len(catalogue.Apps) != 1 || catalogue.SkippedCount != 2 || len(catalogue.Skipped) != 2 {
		t.Fatalf("apps %d, skipped %d %v", len(catalogue.Apps), catalogue.SkippedCount, catalogue.Skipped)
	}

	app := catalogue.App("com.example.notepad")
	if app == nil {
		t.Fatalf("app not found by its lower case id, have %q", catalogue.Apps[0].ID)
	}
	if app.Version != "1.10" {
		t.Errorf("version = %q, the written form was lost", app.Version)
	}
	if app.Title.In("zh-tw") != "記事本" || app.Title.In("de-de") != "Note Pad" {
		t.Errorf("titles = %v", app.Title)
	}
	if app.Category != "Productivity" || app.Developer != "Example" || app.NeedsCasaOS {
		t.Errorf("unexpected record %+v", app)
	}
	if catalogue.App("nothing") != nil {
		t.Error("found an app that does not exist")
	}
}

func TestReadDetail(t *testing.T) {
	file := writeZip(t, "s/Apps/NotePad/docker-compose.yml", noteApp)
	catalogue, err := ReadCatalogue(file)
	if err != nil {
		t.Fatalf("ReadCatalogue: %v", err)
	}
	detail, err := catalogue.ReadDetail(file, catalogue.Apps[0])
	if err != nil {
		t.Fatalf("ReadDetail: %v", err)
	}
	if detail.Description.In("en-us") != "A place for notes." || detail.Author != "Tester" || detail.UpdatedOn != "2026-12-01" {
		t.Errorf("unexpected detail %+v", detail)
	}
	if len(detail.Tips) != 2 || detail.Tips[0].In("en-us") != "First tip" || detail.Tips[1].In("en-us") != "Second tip" {
		t.Errorf("tips = %v", detail.Tips)
	}
	if strings.Join(detail.Images, " ") != "example/database:9 example/note-pad:1.2" {
		t.Errorf("images = %v", detail.Images)
	}
	if detail.Website != "https://example.com/" {
		t.Errorf("website = %q", detail.Website)
	}
	if detail.Repo != "" {
		t.Errorf("a script link was passed on: %q", detail.Repo)
	}
	if detail.Compose != noteApp {
		t.Error("the compose file was changed")
	}
}

func TestReadCatalogueRefuses(t *testing.T) {
	notZip := filepath.Join(t.TempDir(), "page.html")
	if err := os.WriteFile(notZip, []byte("<html></html>"), 0644); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		file string
		want error
	}{
		{"not a zip", notZip, errNotZip},
		{"missing file", filepath.Join(t.TempDir(), "none.zip"), errNotZip},
		{"no Apps folder", writeZip(t, "a/readme.md", "x"), errNoApps},
		{"only unreadable apps", writeZip(t, "a/Apps/X/docker-compose.yml", "nope"), errNoApps},
	}
	for _, c := range cases {
		if _, err := ReadCatalogue(c.file); !errors.Is(err, c.want) {
			t.Errorf("%s: got %v, want %v", c.name, err, c.want)
		}
	}
}

func TestStoreLayouts(t *testing.T) {
	cases := []struct {
		name  string
		files []string
		root  string
		ids   string
	}{
		{"at the top", []string{"Apps/A/docker-compose.yml", simpleApp("a", "")}, "", "a"},
		{"deep", []string{"build/x/Apps/A/docker-compose.yaml", simpleApp("a", "")}, "build/x/", "a"},
		{"topmost wins", []string{
			"r/old/Apps/B/docker-compose.yml", simpleApp("b", ""),
			"r/Apps/A/docker-compose.yml", simpleApp("a", "")}, "r/", "a"},
		{"preferred file name", []string{
			"r/Apps/A/compose.yml", simpleApp("second", ""),
			"r/Apps/A/docker-compose.yml", simpleApp("first", "")}, "r/", "first"},
		{"files below an app folder are not apps", []string{
			"r/Apps/A/docker-compose.yml", simpleApp("a", ""),
			"r/Apps/A/examples/docker-compose.yml", simpleApp("x", "")}, "r/", "a"},
	}
	for _, c := range cases {
		catalogue, err := ReadCatalogue(writeZip(t, c.files...))
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		ids := []string{}
		for _, app := range catalogue.Apps {
			ids = append(ids, app.ID)
		}
		if catalogue.root != c.root || strings.Join(ids, " ") != c.ids {
			t.Errorf("%s: root %q, apps %v", c.name, catalogue.root, ids)
		}
	}
}

func TestAppIDsAreUnique(t *testing.T) {
	catalogue, err := ReadCatalogue(writeZip(t,
		"Apps/One/docker-compose.yml", simpleApp("same", "  id: com.example.same\n"),
		"Apps/Two/docker-compose.yml", simpleApp("same", "  id: com.example.same\n"),
		"Apps/Three/docker-compose.yml", simpleApp("same", "  id: ../../etc\n"),
		"Apps/我的/docker-compose.yml", simpleApp("same", "  store_app_id: com.example.same\n"),
	))
	if err != nil {
		t.Fatal(err)
	}
	if len(catalogue.Apps) != 4 || len(catalogue.byID) != 4 {
		t.Fatalf("%d apps with %d ids", len(catalogue.Apps), len(catalogue.byID))
	}
	for id, app := range catalogue.byID {
		if !appIDRegex.MatchString(id) || app.ID != id {
			t.Errorf("bad id %q for %s", id, app.Folder)
		}
	}
}

func TestLenientValues(t *testing.T) {
	//Wrong kinds of values are left out, the app stays
	file, err := parseCompose([]byte(`name: odd
services:
  app:
    image: [not, text]
    volumes: {a: b}
x-casaos:
  title: Only one language
  tagline: [a, b]
  description: ~
  category: {a: b}
  version: 2
  architectures: amd64
  screenshot_link: ~
  tips: nothing
`))
	if err != nil {
		t.Fatalf("parseCompose: %v", err)
	}
	block := file.Store
	if block.Title.In("ko-kr") != "Only one language" || block.Version != "2" || len(block.Architectures) != 1 {
		t.Errorf("unexpected block %+v", block)
	}
	if block.Tagline != nil || block.Description != nil || block.Category != "" || block.Screenshots != nil || block.Tips != nil {
		t.Errorf("odd values were kept: %+v", block)
	}
}

func TestAliasBombIsRefused(t *testing.T) {
	var b strings.Builder
	b.WriteString("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n")
	for i := 1; i < 12; i++ {
		fmt.Fprintf(&b, "a%d: &a%d [%s]\n", i, i, strings.TrimSuffix(strings.Repeat(fmt.Sprintf("*a%d, ", i-1), 10), ", "))
	}
	b.WriteString("services:\n  app:\n    image: x\n    volumes: *a11\nx-casaos:\n  title: *a11\n  screenshot_link: *a11\n")
	file, err := parseCompose([]byte(b.String()))
	if err == nil && len(file.Store.Screenshots) > maxListItems {
		t.Errorf("expanded to %d items", len(file.Store.Screenshots))
	}
}

func TestLongTextsAreCut(t *testing.T) {
	file, err := parseCompose([]byte(simpleApp("a", "  description: "+strings.Repeat("字", maxTextLength+50)+"\n")))
	if err != nil {
		t.Fatal(err)
	}
	if got := len([]rune(file.Store.Description.In("en-us"))); got != maxTextLength {
		t.Errorf("kept %d characters", got)
	}
}

func TestDamagedComposeFilesDoNotPanic(t *testing.T) {
	source := []byte(noteApp)
	for i := 0; i < len(source); i += 3 {
		for _, replacement := range []byte{0, '\t', ':', '&', '*', '-', '"', 0xff} {
			broken := append([]byte{}, source...)
			broken[i] = replacement
			parseCompose(broken)
		}
		parseCompose(source[:i])
	}
}

func TestReadEntryLimit(t *testing.T) {
	file := writeZip(t, "big.txt", strings.Repeat("a", 5000))
	if _, err := readZipFile(file, "big.txt", 4999); !errors.Is(err, errTooBig) {
		t.Errorf("got %v, want %v", err, errTooBig)
	}
	if content, err := readZipFile(file, "big.txt", 5000); err != nil || len(content) != 5000 {
		t.Errorf("read %d bytes, %v", len(content), err)
	}

	//A header that claims a small size for a big file
	archive, err := zip.OpenReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	archive.File[0].UncompressedSize64 = 10
	if content, err := readEntry(archive.File[0], 100); err == nil {
		t.Errorf("read %d bytes of a file with a wrong size", len(content))
	}
}

func TestNeedsCasaOS(t *testing.T) {
	cases := map[string]bool{}
	for _, line := range strings.Split(`yes /usr/bin/casaos-cli:/usr/bin/casaos-cli
yes /var/lib/casaos/apps:/apps
yes /etc/casaos/gateway.ini:/gateway.ini
no /DATA/AppData/casaos-toolbox:/data
no /etc/localtime:/etc/localtime:ro
no casaos-data:/data`, "\n") {
		answer, volume, _ := strings.Cut(line, " ")
		cases[volume] = answer == "yes"
	}
	for volume, want := range cases {
		compose := "services:\n  app:\n    image: x\n    volumes:\n      - " + volume + "\nx-casaos:\n  title: a\n"
		file, err := parseCompose([]byte(compose))
		if err != nil {
			t.Fatalf("%s: %v", volume, err)
		}
		if got := newApp("a", "", file, nil).NeedsCasaOS; got != want {
			t.Errorf("%s: NeedsCasaOS = %v, want %v", volume, got, want)
		}
	}
}

func TestRunsOn(t *testing.T) {
	cases := []struct {
		listed []string
		engine string
		want   bool
	}{
		{[]string{"amd64"}, "amd64", true},
		{[]string{"amd64"}, "x86_64", true},
		{[]string{"amd64"}, "arm64", false},
		{[]string{"arm64", "amd64"}, "aarch64", true},
		{nil, "arm64", true},
		{[]string{"amd64"}, "", true},
	}
	for _, c := range cases {
		app := &App{Architectures: c.listed}
		if got := app.RunsOn(c.engine); got != c.want {
			t.Errorf("%v on %q = %v, want %v", c.listed, c.engine, got, c.want)
		}
	}
	for name, want := range map[string]string{"linux/arm/v7": "arm", "ARM64": "arm64", " x86-64 ": "amd64", "i386": "386", "riscv64": "riscv64"} {
		if got := normalizeArchitecture(name); got != want {
			t.Errorf("normalizeArchitecture(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestTextIn(t *testing.T) {
	full := Text{"en_us": "en", "zh_tw": "tw", "zh_cn": "cn", "pt_br": "br"}
	cases := []struct {
		text Text
		lang string
		want string
	}{
		{full, "zh-tw", "tw"},
		{full, "zh-hk", "tw"},
		{full, "zh-sg", "cn"},
		{full, "ZH_CN", "cn"},
		{full, "pt-pt", "br"},
		{full, "ja-jp", "en"},
		{full, "", "en"},
		{Text{"zh_cn": "cn"}, "zh-tw", "cn"},
		{Text{"en_gb": "gb", "de_de": "de"}, "ja-jp", "gb"},
		{Text{"de_de": "de"}, "ja-jp", "de"},
		{nil, "en-us", ""},
	}
	for _, c := range cases {
		if got := c.text.In(c.lang); got != c.want {
			t.Errorf("%v.In(%q) = %q, want %q", c.text, c.lang, got, c.want)
		}
	}
}

func TestWebLink(t *testing.T) {
	for link, want := range map[string]bool{
		"https://example.com/a?b=c": true, "HTTP://example.com": true,
		"javascript:alert(1)": false, "//example.com": false, "https://a\"onclick=": false, "": false,
	} {
		if got := webLink(link) != ""; got != want {
			t.Errorf("webLink(%q) kept = %v, want %v", link, got, want)
		}
	}
}
