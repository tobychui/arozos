package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// ---------- api.json ----------

// API mirrors src/web/Terminal/docs/api.json.
type API struct {
	Version  string     `json:"_version"`
	Sections []*Section `json:"sections"`
}

type Section struct {
	ID        string      `json:"id"`
	Name      string      `json:"name"`
	Desc      string      `json:"desc"`
	Load      string      `json:"load"`
	Functions []*Function `json:"functions"`
}

type Function struct {
	Name    string `json:"name"`
	Sig     string `json:"sig"`
	Desc    string `json:"desc"`
	Ret     string `json:"ret"`
	Example string `json:"example"`

	// Since is the AgiVersion the function first shipped in ("1.0" for
	// everything older than the version constant). Changes lists later
	// versions that changed what it does, oldest first.
	Since   string   `json:"since"`
	Changes []Change `json:"changes"`

	names []string // Name split into the identifiers it covers
}

// Change is one version that changed a function, e.g. {"4.1", "Reads RAR archives."}.
type Change struct {
	Version string `json:"version"`
	Note    string `json:"note"`
}

// compareVersions orders dotted versions numerically ("3.10" after "3.9").
// It returns -1, 0 or 1; a part that is not a number counts as 0.
func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

// Names lists every identifier an entry documents. "http.put / http.patch"
// covers both, and "notification.PRIORITY_LOW / PRIORITY_HIGH" lends its
// prefix to the bare names after it.
func (f *Function) Names() []string {
	if f.names == nil {
		f.names = expandNames(f.Name)
	}
	return f.names
}

func expandNames(name string) []string {
	var out []string
	prefix := ""
	for _, part := range strings.Split(name, "/") {
		p := strings.TrimSpace(part)
		p = strings.TrimSuffix(p, "()")
		if p == "" {
			continue
		}
		if i := strings.LastIndex(p, "."); i >= 0 {
			prefix = p[:i+1]
		} else if prefix != "" {
			p = prefix + p
		}
		out = append(out, p)
	}
	return out
}

func loadAPI(path string) (*API, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	api := &API{}
	if err := json.Unmarshal(raw, api); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if len(api.Sections) == 0 {
		return nil, fmt.Errorf("%s has no sections", path)
	}
	seen := map[string]bool{}
	for _, s := range api.Sections {
		if s.ID == "" || seen[s.ID] {
			return nil, fmt.Errorf("%s: section id %q is empty or repeated", path, s.ID)
		}
		seen[s.ID] = true
	}
	return api, nil
}

// checkVersions lists the api.json entries whose version labels are missing
// or impossible: no since, a version newer than the runtime, or a change
// that is not after the since version and in order.
func checkVersions(api *API, current string) []string {
	var out []string
	for _, s := range api.Sections {
		for _, f := range s.Functions {
			where := s.ID + ": " + f.Name
			if f.Since == "" {
				out = append(out, where+" has no since")
				continue
			}
			if compareVersions(f.Since, current) > 0 {
				out = append(out, where+" since "+f.Since+" is newer than AgiVersion "+current)
			}
			prev := f.Since
			for _, c := range f.Changes {
				switch {
				case c.Version == "" || c.Note == "":
					out = append(out, where+" has a change without a version or note")
				case compareVersions(c.Version, prev) <= 0:
					out = append(out, where+" change "+c.Version+" is not after "+prev)
				case compareVersions(c.Version, current) > 0:
					out = append(out, where+" change "+c.Version+" is newer than AgiVersion "+current)
				}
				if c.Version != "" {
					prev = c.Version
				}
			}
		}
	}
	return out
}

var agiVersionRe = regexp.MustCompile(`AgiVersion\s+string\s*=\s*"([^"]+)"`)

// readAgiVersion takes the runtime version from the AgiVersion constant, so
// the docs always name the version they were built from.
func readAgiVersion(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	m := agiVersionRe.FindSubmatch(raw)
	if m == nil {
		return "", fmt.Errorf("%s: AgiVersion constant not found", path)
	}
	return string(m[1]), nil
}

// ---------- icons ----------

// loadIcons reads every SVG of the given folders; an earlier folder wins, so
// this tool's own icons/ can add to (or replace) the website's set.
func loadIcons(dirs []string) (map[string]template.HTML, error) {
	icons := map[string]template.HTML{}
	for _, dir := range dirs {
		files, err := filepath.Glob(filepath.Join(dir, "*.svg"))
		if err != nil {
			return nil, err
		}
		for _, f := range files {
			name := strings.TrimSuffix(filepath.Base(f), ".svg")
			if _, ok := icons[name]; ok {
				continue
			}
			raw, err := os.ReadFile(f)
			if err != nil {
				return nil, err
			}
			icons[name] = template.HTML(strings.TrimSpace(string(raw)))
		}
	}
	if _, ok := icons["logo"]; !ok {
		return nil, errors.New("no logo.svg found in the icon folders")
	}
	return icons, nil
}

// ---------- front matter ----------

// splitFrontMatter separates a "---" delimited block of "key: value" lines
// from the Markdown after it.
func splitFrontMatter(src string) (map[string]string, string, error) {
	src = strings.ReplaceAll(src, "\r\n", "\n")
	fm := map[string]string{}
	if !strings.HasPrefix(src, "---\n") {
		return fm, src, nil
	}
	end := strings.Index(src[4:], "\n---\n")
	if end < 0 {
		return nil, "", errors.New("front matter is not closed with ---")
	}
	for _, line := range strings.Split(src[4:4+end], "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			return nil, "", fmt.Errorf("front matter line %q has no colon", line)
		}
		fm[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return fm, src[4+end+5:], nil
}

func atoiDefault(s string, def int) int {
	if n, err := strconv.Atoi(s); err == nil {
		return n
	}
	return def
}

// ---------- guides ----------

type Guide struct {
	Slug    string
	Title   string
	Group   string
	Summary string
	Order   int
	Body    string
}

// groupOrder is the sidebar order of guide groups; unknown groups follow.
var groupOrder = []string{"Getting started", "Guides"}

func loadGuides(dir string) ([]*Guide, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.md"))
	if err != nil {
		return nil, err
	}
	var out []*Guide
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		fm, body, err := splitFrontMatter(string(raw))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f, err)
		}
		g := &Guide{
			Slug:    strings.TrimSuffix(filepath.Base(f), ".md"),
			Title:   fm["title"],
			Group:   fm["group"],
			Summary: fm["summary"],
			Order:   atoiDefault(fm["order"], 1000),
			Body:    body,
		}
		if g.Title == "" {
			return nil, fmt.Errorf("%s: front matter needs a title", f)
		}
		if g.Slug == "index" || g.Slug == "playground" {
			return nil, fmt.Errorf("%s: %q is reserved for a generated page", f, g.Slug)
		}
		if g.Group == "" {
			g.Group = "Guides"
		}
		out = append(out, g)
	}
	sort.SliceStable(out, func(i, j int) bool {
		gi, gj := indexOf(groupOrder, out[i].Group), indexOf(groupOrder, out[j].Group)
		if gi != gj {
			return gi < gj
		}
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].Slug < out[j].Slug
	})
	return out, nil
}

func indexOf(list []string, s string) int {
	for i, v := range list {
		if v == s {
			return i
		}
	}
	return len(list)
}

// ---------- samples ----------

// Sample is a ready-made playground script from samples/*.agi. The file
// starts with a /*--- ... ---*/ block of "key: value" lines.
type Sample struct {
	ID      string          `json:"id"`
	Title   string          `json:"title"`
	Group   string          `json:"group"`
	Summary string          `json:"summary"`
	Path    string          `json:"path"`            // vpath the script is saved at, web:/... by default
	Setup   json.RawMessage `json:"setup,omitempty"` // request, mocks and files the sample needs
	Code    string          `json:"code"`
}

func loadSamples(dir string) ([]*Sample, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.agi"))
	if err != nil {
		return nil, err
	}
	sort.Strings(files)
	var out []*Sample
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		src := strings.ReplaceAll(string(raw), "\r\n", "\n")
		if !strings.HasPrefix(src, "/*---\n") {
			return nil, fmt.Errorf("%s: must start with a /*--- header", f)
		}
		end := strings.Index(src, "\n---*/\n")
		if end < 0 {
			return nil, fmt.Errorf("%s: header is not closed with ---*/", f)
		}
		fm, _, err := splitFrontMatter("---\n" + src[6:end] + "\n---\n")
		if err != nil {
			return nil, fmt.Errorf("%s: %w", f, err)
		}
		id := strings.TrimSuffix(filepath.Base(f), ".agi")
		// A leading "NN-" orders the files and is not part of the id.
		if i := strings.Index(id, "-"); i > 0 {
			if _, err := strconv.Atoi(id[:i]); err == nil {
				id = id[i+1:]
			}
		}
		s := &Sample{
			ID:      id,
			Title:   fm["title"],
			Group:   fm["group"],
			Summary: fm["summary"],
			Path:    fm["path"],
			Code:    strings.TrimLeft(src[end+7:], "\n"),
		}
		if s.Title == "" {
			return nil, fmt.Errorf("%s: header needs a title", f)
		}
		if s.Path == "" {
			s.Path = "Playground/" + id + ".agi"
		}
		if !strings.Contains(s.Path, ":/") {
			s.Path = "web:/" + strings.TrimPrefix(s.Path, "/")
		}
		// setup is one line of JSON: {"request":{...},"mocks":{...},"files":[{"path":"user:/a.txt","text":"..."}]}
		if p := fm["setup"]; p != "" {
			if !json.Valid([]byte(p)) {
				return nil, fmt.Errorf("%s: setup is not valid JSON", f)
			}
			s.Setup = json.RawMessage(p)
		}
		out = append(out, s)
	}
	return out, nil
}

// writeJSON writes v compactly; the playground reads these at run time.
func writeJSON(path string, v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return err
	}
	return writeFile(path, buf.Bytes())
}

func writeFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}
