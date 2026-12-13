// Command licensegen builds the list shown in System Settings > About >
// Open Source from three sources: the Go modules linked into ArozOS, the name
// tables of the shipped fonts and the hand kept entries in components.json.
//
// Run it from this folder with "go run ." after adding or upgrading a
// dependency. See README.md.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"
)

// Component is one entry of the published list.
type Component struct {
	Name      string   `json:"name"`
	Version   string   `json:"version,omitempty"`
	Category  string   `json:"category"`
	License   string   `json:"license"`
	URL       string   `json:"url,omitempty"`
	Copyright string   `json:"copyright,omitempty"`
	UsedBy    []string `json:"usedBy,omitempty"`
	Note      string   `json:"note,omitempty"`
	Texts     []string `json:"texts,omitempty"`

	// Files are license files, relative to src/ (components.json only).
	Files []string `json:"files,omitempty"`
}

type fontDir struct {
	Dir    string `json:"dir"`
	UsedBy string `json:"usedBy"`
}

type goOverride struct {
	License   string   `json:"license"`
	Copyright string   `json:"copyright"`
	Files     []string `json:"files"`
}

type manifest struct {
	// FontLicenses names the license of families whose name table has none.
	FontLicenses map[string]string     `json:"fontLicenses"`
	GoOverrides  map[string]goOverride `json:"goOverrides"`
	FontDirs     []fontDir             `json:"fontDirs"`
	Components   []Component           `json:"components"`
}

type output struct {
	Components []Component       `json:"components"`
	Texts      map[string]string `json:"texts"`
	// NotShipped are go.mod requirements that no release binary links.
	NotShipped []string `json:"notShipped"`
}

// targets mirrors PLATFORMS in src/Makefile.
var targets = []string{
	"darwin/amd64", "darwin/arm64", "linux/amd64", "linux/386", "linux/arm",
	"linux/arm64", "linux/mipsle", "linux/riscv64", "linux/loong64",
	"windows/amd64", "windows/arm64",
}

var categories = map[string]int{"web": 0, "go": 1, "engine": 2, "font": 3, "media": 4}

const outputPath = "web/SystemAO/info/license/licenses.json"

func main() {
	src := flag.String("src", filepath.Join("..", "..", "src"), "path of the ArozOS src folder")
	flag.Parse()
	if err := run(*src, "."); err != nil {
		fmt.Fprintln(os.Stderr, "licensegen:", err)
		os.Exit(1)
	}
}

func run(src, here string) error {
	raw, err := os.ReadFile(filepath.Join(here, "components.json"))
	if err != nil {
		return err
	}
	var m manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return fmt.Errorf("components.json: %w", err)
	}

	out := output{Texts: map[string]string{}}

	manual, err := manualComponents(m.Components, src, here, out.Texts)
	if err != nil {
		return err
	}
	modules, linked, err := goComponents(src, m.GoOverrides, out.Texts)
	if err != nil {
		return err
	}
	fonts, err := fontComponents(m.FontDirs, m.FontLicenses, src, out.Texts)
	if err != nil {
		return err
	}
	out.Components = merge(append(append(manual, modules...), fonts...))
	sortComponents(out.Components)

	gomod, err := os.ReadFile(filepath.Join(src, "go.mod"))
	if err != nil {
		return err
	}
	out.NotShipped = []string{}
	for _, path := range requiredModules(string(gomod)) {
		if !linked[path] {
			out.NotShipped = append(out.NotShipped, path)
		}
	}
	sort.Strings(out.NotShipped)

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", " ")
	if err := enc.Encode(out); err != nil {
		return err
	}
	target := filepath.Join(src, filepath.FromSlash(outputPath))
	if err := os.WriteFile(target+".tmp", buf.Bytes(), 0644); err != nil {
		return err
	}
	if err := os.Rename(target+".tmp", target); err != nil {
		return err
	}
	fmt.Printf("%d components, %d license texts written to %s\n", len(out.Components), len(out.Texts), target)
	return nil
}

func sortComponents(list []Component) {
	sort.SliceStable(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if categories[a.Category] != categories[b.Category] {
			return categories[a.Category] < categories[b.Category]
		}
		if !strings.EqualFold(a.Name, b.Name) {
			return strings.ToLower(a.Name) < strings.ToLower(b.Name)
		}
		return a.Version < b.Version
	})
}

// merge folds a hand kept font (a web font the name table reader cannot open)
// into the entry of the same family found in the font folders.
func merge(list []Component) []Component {
	result := []Component{}
	fonts := map[string]int{}
	for _, c := range list {
		if c.Category != "font" {
			result = append(result, c)
			continue
		}
		i, seen := fonts[c.Name]
		if !seen {
			fonts[c.Name] = len(result)
			result = append(result, c)
			continue
		}
		for _, app := range c.UsedBy {
			if !contains(result[i].UsedBy, app) {
				result[i].UsedBy = append(result[i].UsedBy, app)
			}
		}
	}
	return result
}

// addText stores a license text once and returns its id.
func addText(texts map[string]string, text string) string {
	text = strings.TrimSpace(strings.ReplaceAll(strings.TrimPrefix(text, string(rune(0xFEFF))), "\r\n", "\n"))
	sum := sha256.Sum256([]byte(text))
	id := hex.EncodeToString(sum[:6])
	texts[id] = text
	return id
}

// manualComponents resolves the license text of the hand kept entries: their
// own files, else texts/<SPDX id>.txt with the copyright line filled in.
func manualComponents(list []Component, src, here string, texts map[string]string) ([]Component, error) {
	result := []Component{}
	for _, c := range list {
		if c.Name == "" || c.License == "" {
			return nil, fmt.Errorf("components.json: entry %q needs a name and a license", c.Name)
		}
		if _, ok := categories[c.Category]; !ok {
			return nil, fmt.Errorf("components.json: %s has unknown category %q", c.Name, c.Category)
		}
		for _, f := range c.Files {
			data, err := os.ReadFile(filepath.Join(src, filepath.FromSlash(f)))
			if err != nil {
				return nil, fmt.Errorf("%s: %w", c.Name, err)
			}
			c.Texts = append(c.Texts, addText(texts, string(data)))
		}
		if len(c.Files) == 0 {
			tmpl, err := os.ReadFile(filepath.Join(here, "texts", c.License+".txt"))
			if err != nil {
				return nil, fmt.Errorf("%s: no license files and no template: %w", c.Name, err)
			}
			if c.Copyright == "" && bytes.Contains(tmpl, []byte("{{copyright}}")) {
				return nil, fmt.Errorf("%s: the %s template needs a copyright line", c.Name, c.License)
			}
			c.Texts = append(c.Texts, addText(texts, strings.ReplaceAll(string(tmpl), "{{copyright}}", c.Copyright)))
		}
		c.Files = nil
		result = append(result, c)
	}
	return result, nil
}

type linkedModule struct {
	path, version, dir string
}

// linkedModules asks the go tool which modules end up in a release binary.
func linkedModules(src string) ([]linkedModule, error) {
	found := map[string]linkedModule{}
	for _, target := range targets {
		goos, goarch, _ := strings.Cut(target, "/")
		cmd := exec.Command("go", "list", "-deps", "-f",
			"{{with .Module}}{{if not .Main}}{{.Path}}|{{.Version}}|{{if .Replace}}{{.Replace.Dir}}{{else}}{{.Dir}}{{end}}{{end}}{{end}}", ".")
		cmd.Dir = src
		cmd.Env = append(os.Environ(), "GOOS="+goos, "GOARCH="+goarch, "CGO_ENABLED=0")
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		stdout, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("go list for %s: %w\n%s", target, err, stderr.String())
		}
		for _, line := range strings.Split(string(stdout), "\n") {
			parts := strings.Split(strings.TrimSpace(line), "|")
			if len(parts) == 3 {
				found[parts[0]] = linkedModule{parts[0], parts[1], parts[2]}
			}
		}
	}
	result := []linkedModule{}
	for _, mod := range found {
		result = append(result, mod)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].path < result[j].path })
	return result, nil
}

// goComponents lists the linked modules and the Go standard library.
func goComponents(src string, overrides map[string]goOverride, texts map[string]string) ([]Component, map[string]bool, error) {
	modules, err := linkedModules(src)
	if err != nil {
		return nil, nil, err
	}
	goroot, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		return nil, nil, fmt.Errorf("go env GOROOT: %w", err)
	}
	modules = append(modules, linkedModule{"Go standard library", "", strings.TrimSpace(string(goroot))})

	linked := map[string]bool{}
	result := []Component{}
	problems := []string{}
	for _, mod := range modules {
		linked[mod.path] = true
		override := overrides[mod.path]
		files := override.Files
		if len(files) == 0 {
			entries, err := os.ReadDir(mod.dir)
			if err != nil {
				return nil, nil, fmt.Errorf("%s: %w (run go mod download)", mod.path, err)
			}
			for _, e := range entries {
				if !e.IsDir() && isLicenseFile(e.Name()) {
					files = append(files, e.Name())
				}
			}
		}
		if len(files) == 0 {
			// The stand-ins in third_party/ are ArozOS's own code.
			if strings.Contains(filepath.ToSlash(mod.dir), "/third_party/") {
				continue
			}
			problems = append(problems, mod.path+": no license file, add a goOverrides entry")
			continue
		}

		c := Component{
			Name:     mod.path,
			Version:  shortVersion(mod.version),
			Category: "go",
			URL:      "https://pkg.go.dev/" + mod.path,
			UsedBy:   []string{"Server"},
		}
		if mod.path == "Go standard library" {
			c.URL = "https://go.dev/"
		}
		ids := []string{}
		for _, name := range files {
			data, err := os.ReadFile(filepath.Join(mod.dir, filepath.FromSlash(name)))
			if err != nil {
				return nil, nil, fmt.Errorf("%s: %w", mod.path, err)
			}
			c.Texts = append(c.Texts, addText(texts, string(data)))
			if c.Copyright == "" {
				c.Copyright = copyrightLine(string(data))
			}
			// A NOTICE credits people, it does not license anything.
			if strings.HasPrefix(strings.ToUpper(filepath.Base(name)), "NOTICE") {
				continue
			}
			for _, id := range strings.Split(classify(string(data)), " AND ") {
				if id != "" && !contains(ids, id) {
					ids = append(ids, id)
				}
			}
		}
		sort.Strings(ids)
		c.License = strings.Join(ids, " AND ")
		if override.License != "" {
			c.License = override.License
		}
		if override.Copyright != "" {
			c.Copyright = override.Copyright
		}
		if c.License == "" {
			problems = append(problems, mod.path+": license not recognised, review it and add a goOverrides entry")
			continue
		}
		result = append(result, c)
	}
	if len(problems) > 0 {
		return nil, nil, errors.New(strings.Join(problems, "\n"))
	}
	return result, linked, nil
}

var licenseFileName = regexp.MustCompile(`(?i)^(un)?(licen[sc]e|copying|notice)([-._].*)?$`)

func isLicenseFile(name string) bool {
	return licenseFileName.MatchString(name) && !strings.HasSuffix(strings.ToLower(name), ".go")
}

// classify returns the SPDX id of a license text, several joined by AND, or ""
// when it is not one it knows.
func classify(text string) string {
	t := strings.ToLower(strings.Join(strings.Fields(text), " "))
	ids := []string{}
	add := func(id string, match bool) {
		if match {
			ids = append(ids, id)
		}
	}
	mpl := strings.Contains(t, "mozilla public license") && strings.Contains(t, "2.0")
	add("MPL-2.0", mpl)
	add("Apache-2.0", strings.Contains(t, "apache license") && strings.Contains(t, "version 2.0"))
	lgpl := strings.Contains(t, "gnu lesser general public license version")
	add("LGPL", lgpl && !mpl)
	// MPL-2.0 names the GNU licenses as compatible ones, so it is not GPL.
	add("GPL", !lgpl && !mpl && strings.Contains(t, "gnu general public license version"))
	add("MIT", strings.Contains(t, "permission is hereby granted, free of charge"))
	if strings.Contains(t, "redistribution and use in source and binary forms") {
		if strings.Contains(t, "neither the name") || strings.Contains(t, "may not be used to endorse") ||
			strings.Contains(t, "names of its contributors") || strings.Contains(t, "name of the author may not") {
			add("BSD-3-Clause", true)
		} else {
			add("BSD-2-Clause", true)
		}
	}
	add("ISC", strings.Contains(t, "for any purpose with or without fee is hereby granted"))
	add("Unlicense", strings.Contains(t, "this is free and unencumbered software"))
	add("CC0-1.0", strings.Contains(t, "cc0 1.0"))
	sort.Strings(ids)
	return strings.Join(ids, " AND ")
}

var copyrightPattern = regexp.MustCompile(`^\W*(Portions )?(Copyright|COPYRIGHT)\s+(\([cC]\)|©|[0-9]{4}|[\w ]+ (19|20)[0-9]{2})`)

// copyrightLine returns the first real copyright notice of a license text,
// skipping template placeholders and the license authors' own.
func copyrightLine(text string) string {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if !copyrightPattern.MatchString(line) || strings.Contains(line, "[yyyy]") ||
			strings.Contains(line, "Free Software Foundation") {
			continue
		}
		return strings.TrimLeft(line, "#*/ ")
	}
	return ""
}

var pseudoVersion = regexp.MustCompile(`[0-9]{14}-[0-9a-f]{12}`)

// shortVersion trims Go pseudo versions down to the commit.
func shortVersion(v string) string {
	v = strings.TrimSuffix(v, "+incompatible")
	if found := pseudoVersion.FindString(v); found != "" {
		return found[len(found)-12:]
	}
	return v
}

var requireLine = regexp.MustCompile(`^(?:require\s+)?([^\s()]+\.[^\s()]+/\S*|[^\s()]+\.[a-z]+)\s+v[0-9]`)

// requiredModules returns every module path a go.mod requires.
func requiredModules(gomod string) []string {
	result := []string{}
	for _, line := range strings.Split(gomod, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "replace ") || strings.Contains(line, "=>") {
			continue
		}
		if m := requireLine.FindStringSubmatch(line); m != nil {
			result = append(result, m[1])
		}
	}
	return result
}

func contains(list []string, s string) bool {
	for _, item := range list {
		if item == s {
			return true
		}
	}
	return false
}

// readFontNames reads the Windows English records of a TTF / OTF name table.
func readFontNames(path string) (map[uint16]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	return parseFontNames(data)
}

func parseFontNames(data []byte) (map[uint16]string, error) {
	bad := errors.New("not a readable font")
	be := binary.BigEndian
	if len(data) < 12 {
		return nil, bad
	}
	tables := int(be.Uint16(data[4:]))
	for i := 0; i < tables; i++ {
		rec := 12 + i*16
		if rec+16 > len(data) {
			return nil, bad
		}
		if string(data[rec:rec+4]) != "name" {
			continue
		}
		off := uint64(be.Uint32(data[rec+8:]))
		length := uint64(be.Uint32(data[rec+12:]))
		if off+length > uint64(len(data)) || length < 6 {
			return nil, bad
		}
		table := data[off : off+length]
		count := int(be.Uint16(table[2:]))
		strOff := int(be.Uint16(table[4:]))
		names := map[uint16]string{}
		for j := 0; j < count; j++ {
			r := 6 + j*12
			if r+12 > len(table) {
				return nil, bad
			}
			platform, language, id := be.Uint16(table[r:]), be.Uint16(table[r+4:]), be.Uint16(table[r+6:])
			start := strOff + int(be.Uint16(table[r+10:]))
			end := start + int(be.Uint16(table[r+8:]))
			if platform != 3 || language != 0x409 || end > len(table) {
				continue
			}
			units := make([]uint16, (end-start)/2)
			for k := range units {
				units[k] = be.Uint16(table[start+k*2:])
			}
			names[id] = string(utf16.Decode(units))
		}
		return names, nil
	}
	return nil, bad
}

// fontComponents lists one entry per font family found in the font folders.
func fontComponents(dirs []fontDir, known map[string]string, src string, texts map[string]string) ([]Component, error) {
	licenseFiles := map[string]string{
		"OFL-1.1":    "web/Office/common/fonts/OFL.txt",
		"Apache-2.0": "web/Office/common/fonts/LICENSE-Apache-2.0.txt",
	}
	families := map[string]*Component{}
	for _, d := range dirs {
		root := filepath.Join(src, filepath.FromSlash(d.Dir))
		paths := []string{}
		err := filepath.WalkDir(root, func(path string, e os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if ext := strings.ToLower(filepath.Ext(path)); !e.IsDir() && (ext == ".ttf" || ext == ".otf") {
				paths = append(paths, path)
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		for _, path := range paths {
			names, err := readFontNames(path)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", path, err)
			}
			family := names[16]
			if family == "" {
				family = names[1]
			}
			about := strings.ToLower(names[13] + " " + names[14] + " " + names[0])
			license := ""
			switch {
			case known[family] != "":
				license = known[family]
			case strings.Contains(about, "apache"):
				license = "Apache-2.0"
			case strings.Contains(about, "open font") || strings.Contains(about, "ofl"):
				license = "OFL-1.1"
			default:
				return nil, fmt.Errorf("%s: font license not recognised", path)
			}
			c := families[family]
			if c == nil {
				data, err := os.ReadFile(filepath.Join(src, filepath.FromSlash(licenseFiles[license])))
				if err != nil {
					return nil, err
				}
				copyright, _, _ := strings.Cut(strings.TrimSpace(names[0]), "\n")
				c = &Component{Name: family, Category: "font", License: license, Copyright: copyright,
					Texts: []string{addText(texts, string(data))}}
				families[family] = c
			}
			if !contains(c.UsedBy, d.UsedBy) {
				c.UsedBy = append(c.UsedBy, d.UsedBy)
			}
		}
	}
	result := []Component{}
	for _, c := range families {
		result = append(result, *c)
	}
	sortComponents(result)
	return result, nil
}
