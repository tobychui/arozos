package arozad

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// Every text of the settings page, and every message of this package that can
// appear on it, is there in every language with the same placeholders
func TestEveryTextIsTranslated(t *testing.T) {
	root := filepath.Join("..", "..", "..")
	content, err := os.ReadFile(filepath.Join(root, "system", "locale", "system_settings", "arozad.json"))
	if err != nil {
		t.Skip("the locale files are not here:", err)
	}
	var file struct {
		Keys map[string]struct {
			Strings map[string]string `json:"strings"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(content, &file); err != nil {
		t.Fatal(err)
	}
	page, err := os.ReadFile(filepath.Join(root, "web", "SystemAO", "advance", "arozad.html"))
	if err != nil {
		t.Fatal(err)
	}
	english := map[string]string{}
	collect := func(source, pattern, prefix string) {
		for _, m := range regexp.MustCompile(pattern).FindAllStringSubmatch(source, -1) {
			text := m[2]
			if unquoted := ""; json.Unmarshal([]byte(`"`+text+`"`), &unquoted) == nil {
				text = unquoted
			}
			if old, ok := english[prefix+m[1]]; ok && old != text {
				t.Errorf("%s has two English texts: %q and %q", m[1], old, text)
			}
			english[prefix+m[1]] = text
		}
	}
	collect(string(page), `locale="(arozad/[^"]+)"[^>]*>([^<]*)<`, "")
	collect(string(page), `str\("(arozad/[^"]+)", "((?:[^"\\]|\\.)*)"`, "")
	sources, _ := filepath.Glob("*.go")
	for _, name := range sources {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		source, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		collect(string(source), `problem\("([a-z0-9]+)", "((?:[^"\\]|\\.)*)"`, "problem/")
	}
	if len(english) < 100 {
		t.Fatalf("only %d texts found, the patterns no longer fit", len(english))
	}
	slots := func(text string) []string {
		found := regexp.MustCompile(`\{\w+\}`).FindAllString(text, -1)
		sort.Strings(found)
		return found
	}
	for _, language := range []string{"zh-tw", "zh-hk", "zh-cn", "en-us", "ja-jp", "ko-kr"} {
		texts := file.Keys[language].Strings
		for key, text := range english {
			translated, ok := texts[key]
			if !ok || translated == "" {
				t.Errorf("%s: %s is missing", language, key)
			} else if !reflect.DeepEqual(slots(text), slots(translated)) {
				t.Errorf("%s: the placeholders of %s differ", language, key)
			}
			if language == "en-us" && translated != text {
				t.Errorf("the English text of %s changed: %q in the file, %q in the code", key, translated, text)
			}
		}
	}
}
