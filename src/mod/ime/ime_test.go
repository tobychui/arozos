package ime

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/database"
)

const goodManifest = `{
	"id": "test", "name": "Test IME", "nativeName": "Test", "language": "en", "languageName": "English",
	"label": "T", "scripts": ["js/engine.js", "js/ime.js"],
	"options": [
		{"id": "wide", "type": "bool", "default": true, "label": {"en-us": "Wide"}},
		{"id": "layout", "type": "select", "default": "a", "label": {"en-us": "Layout"},
		 "choices": [{"value": "a", "label": {"en-us": "A"}}, {"value": "b", "label": {"en-us": "B"}}]}
	]
}`

func newTestManager(t *testing.T) (*Manager, string) {
	t.Helper()
	folder := t.TempDir()
	db, err := database.NewDatabase(filepath.Join(folder, "test.db"), false)
	if err != nil {
		t.Fatalf("NewDatabase: %v", err)
	}
	t.Cleanup(db.Close)
	m, err := NewManager(db, "ime", folder)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	return m, folder
}

func TestNewManagerNeedsDatabase(t *testing.T) {
	if _, err := NewManager(nil, "ime", "."); err == nil {
		t.Error("expected an error without a database")
	}
}

func TestParseMethod(t *testing.T) {
	cases := []struct {
		name, from, to string
		ok             bool
	}{
		{"good", "", "", true},
		{"not JSON", `"id"`, `id`, false},
		{"bad id", `"test"`, `"Te/st"`, false},
		{"no label", `"label": "T"`, `"label": ""`, false},
		{"script outside", `js/ime.js`, `../Other/ime.js`, false},
		{"script of another server", `js/ime.js`, `//example.com/ime.js`, false},
		{"absolute script", `js/ime.js`, `/script/ime.js`, false},
		{"not a script", `js/ime.js`, `js/ime.html`, false},
		{"no scripts", `["js/engine.js", "js/ime.js"]`, `[]`, false},
		{"unknown option type", `"bool"`, `"number"`, false},
		{"default of another type", `"default": true`, `"default": "yes"`, false},
		{"default that is no choice", `"default": "a"`, `"default": "c"`, false},
		{"option without label", `{"en-us": "Wide"}`, `{"ja-jp": "Wide"}`, false},
	}
	for _, c := range cases {
		method, err := ParseMethod([]byte(strings.Replace(goodManifest, c.from, c.to, 1)))
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok %v", c.name, err, c.ok)
		}
		if err == nil && (method.ID != "test" || len(method.Options) != 2) {
			t.Errorf("%s: read as %+v", c.name, method)
		}
	}
}

func TestMethods(t *testing.T) {
	m, folder := newTestManager(t)
	write := func(app, content string) {
		if err := os.MkdirAll(filepath.Join(folder, app), 0755); err != nil {
			t.Fatal(err)
		}
		if content != "" {
			if err := os.WriteFile(filepath.Join(folder, app, ManifestFile), []byte(content), 0644); err != nil {
				t.Fatal(err)
			}
		}
	}
	write("B", goodManifest)
	write("A", strings.Replace(strings.Replace(goodManifest, `"test"`, `"other"`, 1), "Test IME", "Another IME", 1))
	write("Keyboard", "")
	write("Broken", "{")
	write("Copy", goodManifest)
	write("Huge", `{"id": "`+strings.Repeat("x", maxManifestSize)+`"}`)
	modules := []Module{}
	for _, app := range []string{"B", "A", "Keyboard", "Broken", "Copy", "Huge", "Missing", "../B", "..", "B/..", ""} {
		modules = append(modules, Module{Name: app, Folder: "web/" + app, Version: "1.0", Icon: app + ".svg", Page: app + "/index.html"})
	}
	modules = append(modules, Module{Name: "A subservice", Folder: "subservice/B"}, Module{Name: "Built in"})
	got := []string{}
	for _, method := range m.Methods(modules) {
		got = append(got, method.ID+" "+method.Folder+" "+method.Version+" "+method.Icon+" "+method.Page)
	}
	if want := []string{"other A 1.0 A.svg A/index.html", "test B 1.0 B.svg B/index.html"}; !reflect.DeepEqual(got, want) {
		t.Errorf("Methods() = %v, want %v", got, want)
	}
}

// A folder with several web apps lists their input methods in one ime.json.
func TestMethodsOfOneFolder(t *testing.T) {
	m, folder := newTestManager(t)
	second := strings.Replace(strings.Replace(goodManifest, `"test"`, `"second"`, 1), "Test IME", "Second IME", 1)
	if err := os.MkdirAll(filepath.Join(folder, "Two"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "Two", ManifestFile), []byte(" ["+goodManifest+","+second+"]"), 0644); err != nil {
		t.Fatal(err)
	}
	module := func(name, page string) Module {
		return Module{Name: name, Folder: "web/Two", Page: "Two/" + page}
	}
	cases := []struct {
		name    string
		modules []Module
		want    []string
	}{
		{"both", []Module{module("Test IME", "a.html"), module("Second IME", "b.html")}, []string{"second Two/b.html", "test Two/a.html"}},
		{"one switched off", []Module{module("Second IME", "b.html")}, []string{"second Two/b.html"}},
		{"not in the list", []Module{module("Third IME", "c.html")}, []string{}},
	}
	for _, c := range cases {
		got := []string{}
		for _, method := range m.Methods(c.modules) {
			got = append(got, method.ID+" "+method.Page)
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: Methods() = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestParseMethods(t *testing.T) {
	cases := []struct {
		name, content string
		want          int // 0 for an error
	}{
		{"one", goodManifest, 1},
		{"a list", "[" + goodManifest + "," + goodManifest + "]", 2},
		{"empty list", "[]", 0},
		{"one of them broken", "[" + goodManifest + ", {}]", 0},
		{"unfinished list", "[" + goodManifest, 0},
		{"nothing", "", 0},
	}
	for _, c := range cases {
		methods, err := ParseMethods([]byte(c.content))
		if (err == nil) != (c.want > 0) || len(methods) != c.want {
			t.Errorf("%s: %d methods, err %v, want %d", c.name, len(methods), err, c.want)
		}
	}
}

// The input methods that come with ArozOS must be complete, and their web apps
// open from System Settings only.
func TestShippedMethods(t *testing.T) {
	web := filepath.Join("..", "..", "web")
	ids := map[string]string{}
	for _, folder := range []string{"JyutpingIME", "ZhuyinIME", "JapaneseIME", "CangjieIME", "KoreanIME"} {
		content, err := os.ReadFile(filepath.Join(web, folder, ManifestFile))
		if err != nil {
			t.Errorf("%s: %v", folder, err)
			continue
		}
		methods, err := ParseMethods(content)
		if err != nil {
			t.Errorf("%s: %v", folder, err)
			continue
		}
		register, err := os.ReadFile(filepath.Join(web, folder, "init.agi"))
		if err != nil {
			t.Errorf("%s: %v", folder, err)
		}
		if !strings.Contains(string(register), "HideInLauncher: true") {
			t.Errorf("%s: shows up in the launchers", folder)
		}
		for _, method := range methods {
			if ids[method.ID] != "" {
				t.Errorf("%s: %s has the id %s too", folder, ids[method.ID], method.ID)
			}
			ids[method.ID] = folder
			if !strings.Contains(string(register), `"`+method.Name+`"`) {
				t.Errorf("%s: init.agi registers no %q", folder, method.Name)
			}
			for _, script := range method.Scripts {
				if _, err := os.Stat(filepath.Join(web, folder, filepath.FromSlash(script))); err != nil {
					t.Errorf("%s: %v", folder, err)
				}
			}
			for _, option := range method.Options {
				texts := []map[string]string{option.Label}
				if option.Desc != nil {
					texts = append(texts, option.Desc)
				}
				for _, choice := range option.Choices {
					texts = append(texts, choice.Label)
				}
				for _, language := range []string{"en-us", "zh-tw", "zh-hk", "zh-cn", "ja-jp", "ko-kr"} {
					for _, text := range texts {
						if text[language] == "" {
							t.Errorf("%s: option %s of %s has a text without %s", folder, option.ID, method.ID, language)
						}
					}
				}
			}
		}
	}
}

func TestValidHotkey(t *testing.T) {
	cases := map[string]bool{
		"": true, "Ctrl+Space": true, "Ctrl+Shift": true, "Alt+Shift": true, "Ctrl+Shift+KeyK": true, "Meta+Space": true,
		"F8": true, "Lang1": true, "Alt+Backquote": true, "CapsLock": true,
		"Space": false, "KeyA": false, "Shift+KeyA": false, "Shift+Space": false, "Ctrl": false, "Shift": false, "Ctrl+Ctrl": false,
		"Ctrl+": false, "+Space": false, "Ctrl+Space+KeyA": false, "Ctrl Space": false, "Enter": false, "Numpad1": false,
		"Ctrl+<script>": false, "Ctrl+Space\n": false,
	}
	for hotkey, want := range cases {
		if got := ValidHotkey(hotkey); got != want {
			t.Errorf("ValidHotkey(%q) = %v, want %v", hotkey, got, want)
		}
	}
}

func TestPreference(t *testing.T) {
	m, _ := newTestManager(t)
	if got := m.Preference("alice"); len(got.Enabled) != 0 || got.Hotkey != DefaultHotkey || got.Options == nil {
		t.Errorf("defaults = %+v", got)
	}
	want := Preference{
		Enabled: []string{"zhuyin", "japanese"}, Hotkey: "",
		Options: map[string]map[string]interface{}{"zhuyin": {"layout": "eten", "wide": false}},
	}
	saved := want
	saved.Enabled = []string{"zhuyin", "japanese", "zhuyin"}
	if err := m.SetPreference("alice", saved); err != nil {
		t.Fatalf("SetPreference: %v", err)
	}
	if got := m.Preference("alice"); !reflect.DeepEqual(got, want) {
		t.Errorf("Preference() = %+v, want %+v", got, want)
	}
	if got := m.Preference("bob"); len(got.Enabled) != 0 {
		t.Errorf("another user has %v", got.Enabled)
	}
}

func TestSetPreferenceRefuses(t *testing.T) {
	m, _ := newTestManager(t)
	many := []string{}
	for i := 0; i <= maxEnabled; i++ {
		many = append(many, fmt.Sprint("ime", i))
	}
	options := func(value interface{}) map[string]map[string]interface{} {
		return map[string]map[string]interface{}{"test": {"x": value}}
	}
	for name, preference := range map[string]Preference{
		"hotkey": {Hotkey: "KeyA"}, "id": {Enabled: []string{"../x"}}, "many": {Enabled: many},
		"number": {Options: options(1.5)}, "nested": {Options: options(map[string]interface{}{})},
		"long": {Options: options(strings.Repeat("x", maxOptionLength+1))},
		"name": {Options: map[string]map[string]interface{}{"A B": {}}},
	} {
		if err := m.SetPreference("alice", preference); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	if got := m.Preference("alice"); got.Hotkey != DefaultHotkey {
		t.Errorf("a refused preference was saved: %+v", got)
	}
}

func TestLearned(t *testing.T) {
	m, _ := newTestManager(t)
	words := map[string]int{"你好": 3, "はし|端": 1, "": 5, "zero": 0, strings.Repeat("長", maxWordLength+1): 1, "often": maxTimes * 2}
	if err := m.SetLearned("alice", "zhuyin", words); err != nil {
		t.Fatalf("SetLearned: %v", err)
	}
	want := map[string]int{"你好": 3, "はし|端": 1, "often": maxTimes}
	if got := m.Learned("alice", "zhuyin"); !reflect.DeepEqual(got, want) {
		t.Errorf("Learned() = %v, want %v", got, want)
	}
	if len(m.Learned("alice", "japanese")) != 0 || len(m.Learned("bob", "zhuyin")) != 0 || len(m.Learned("alice", "../x")) != 0 {
		t.Error("learned words showed up elsewhere")
	}
	if err := m.SetLearned("alice", "../x", words); err == nil {
		t.Error("expected an error for a bad id")
	}
	full := map[string]int{}
	for i := 0; i <= maxLearned; i++ {
		full[fmt.Sprint(i)] = 1
	}
	if err := m.SetLearned("alice", "zhuyin", full); err == nil {
		t.Error("expected an error for too many words")
	}
	if err := m.SetLearned("alice", "zhuyin", nil); err != nil || len(m.Learned("alice", "zhuyin")) != 0 {
		t.Errorf("not cleared: %v", err)
	}
}

func TestForget(t *testing.T) {
	m, _ := newTestManager(t)
	for _, user := range []string{"alice", "bob"} {
		if err := m.SetPreference(user, Preference{Enabled: []string{"zhuyin"}}); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"zhuyin", "japanese"} {
			if err := m.SetLearned(user, id, map[string]int{"x": 1}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := m.Forget("alice"); err != nil {
		t.Fatalf("Forget: %v", err)
	}
	if len(m.Preference("alice").Enabled) != 0 || len(m.Learned("alice", "zhuyin")) != 0 || len(m.Learned("alice", "japanese")) != 0 {
		t.Error("alice was not forgotten")
	}
	if len(m.Preference("bob").Enabled) != 1 || len(m.Learned("bob", "zhuyin")) != 1 {
		t.Error("bob was forgotten too")
	}
}
