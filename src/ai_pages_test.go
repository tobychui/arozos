package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// Every text of the CNN Inference and MCP Servers pages needs a translation
// in every language, and none may be left over.
func TestAIPagesAreTranslated(t *testing.T) {
	used := regexp.MustCompile(`"((?:cnn|mcp)/[a-z_/]*[a-z])"`)
	placeholder := regexp.MustCompile(`\{[a-z]+\}`)
	for page, locale := range map[string]string{"cnninference.html": "cnninference.json", "mcpservers.html": "mcp.json"} {
		html, err := os.ReadFile(filepath.Join("web", "SystemAO", "advance", page))
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(filepath.Join("system", "locale", "system_settings", locale))
		if err != nil {
			t.Fatal(err)
		}
		var file struct {
			Keys map[string]struct {
				Strings map[string]string `json:"strings"`
			} `json:"keys"`
		}
		if err := json.Unmarshal(raw, &file); err != nil {
			t.Fatalf("%s: %v", locale, err)
		}
		english := file.Keys["en-us"].Strings
		for _, language := range []string{"zh-tw", "zh-hk", "zh-cn", "ja-jp", "ko-kr"} {
			strs := file.Keys[language].Strings
			if len(strs) != len(english) {
				t.Errorf("%s: %s has %d texts, English %d", locale, language, len(strs), len(english))
			}
			for key, text := range english {
				want, got := placeholder.FindAllString(text, -1), placeholder.FindAllString(strs[key], -1)
				if strs[key] == "" || len(want) != len(got) {
					t.Errorf("%s: %s in %s is %q", locale, key, language, strs[key])
				}
			}
		}
		for _, match := range used.FindAllStringSubmatch(string(html), -1) {
			if english[match[1]] == "" {
				t.Errorf("%s uses %s, which has no text", page, match[1])
			}
		}
	}
}
