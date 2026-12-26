package agi

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// agentsTexts collects the English texts of the Agents page: what T() is
// called with, the tables whose texts are translated where they are used, the
// skills that come with it, and the messages of its backend.
func agentsTexts(t *testing.T, root string) map[string]bool {
	t.Helper()
	const str = `"(?:[^"\\\n]|\\.)*"`
	comments := regexp.MustCompile(`(?s)/\*.*?\*/|(?m:^\s*//[^\n]*$)`)
	calls := regexp.MustCompile(`\bT\((?:[^()",]*\|\| )?(` + str + `)`)
	tables := regexp.MustCompile(`(?s)var (?:TOOL_DRAFTS|QUESTIONS|SESSION_LABELS|EFFORT_TEXT|MODES|SAMPLES) = (.*?)[}\]];`)
	texts := regexp.MustCompile(`"[A-Z](?:[^"\\\n]|\\.)*"`)
	server := regexp.MustCompile(`(?:type: "notice", text: |new Error\(|refuse\()("[A-Z](?:[^"\\\n]|\\.)* (?:[^"\\\n]|\\.)*")[,)}]`)

	used := map[string]bool{}
	add := func(literal string) {
		var s string
		if err := json.Unmarshal([]byte(literal), &s); err != nil {
			t.Fatalf("%s: %v", literal, err)
		}
		used[s] = true
	}
	read := func(pattern string, each func(source string)) {
		files, _ := filepath.Glob(filepath.Join(root, pattern))
		if len(files) == 0 {
			t.Fatalf("no files match %s", pattern)
		}
		for _, f := range files {
			b, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			each(comments.ReplaceAllString(string(b), ""))
		}
	}
	read("js/*.js", func(source string) {
		for _, m := range calls.FindAllStringSubmatch(source, -1) {
			add(m[1])
		}
		for _, m := range tables.FindAllStringSubmatch(source, -1) {
			for _, s := range texts.FindAllString(m[1], -1) {
				add(s)
			}
		}
	})
	// the skills that come with the app
	head := regexp.MustCompile(`(?m)^(?:name|description): (.+)$`)
	read("skills/*/SKILL.md", func(source string) {
		for _, m := range head.FindAllStringSubmatch(strings.SplitN(source, "\n---", 2)[0], -1) {
			used[strings.TrimSpace(m[1])] = true
		}
	})
	// the settings tools: titles of the changes and names of the areas
	titles := regexp.MustCompile(`\btitle: (` + str + `)`)
	areas := regexp.MustCompile(`(?s)var AREAS = (.*?)\};`)
	read("backend/lib/settings.js", func(source string) {
		for _, m := range titles.FindAllStringSubmatch(source, -1) {
			add(m[1])
		}
		for _, s := range texts.FindAllString(areas.FindString(source), -1) {
			add(s)
		}
	})
	for _, p := range []string{"backend/*.agi", "backend/lib/agent.js", "backend/lib/store.js", "backend/lib/access.js"} {
		read(p, func(source string) {
			for _, m := range server.FindAllStringSubmatch(source, -1) {
				add(m[1])
			}
		})
	}
	// only a broken client ever sees these
	for _, s := range []string{"Send a JSON object by POST", "Unknown action", "Invalid request"} {
		delete(used, s)
	}
	return used
}

func TestAgentsLocaleIsComplete(t *testing.T) {
	root := filepath.Join("..", "..", "web", "Agents")
	b, err := os.ReadFile(filepath.Join(root, "locale", "agents.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Keys map[string]struct {
			Name    string            `json:"name"`
			Strings map[string]string `json:"strings"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	used := agentsTexts(t, root)
	if len(used) < 200 {
		t.Fatalf("the scan found only %d texts", len(used))
	}
	values := regexp.MustCompile(`%\d`)
	marks := func(s string) string {
		m := values.FindAllString(s, -1)
		sort.Strings(m)
		return strings.Join(m, "")
	}
	for _, lang := range []string{"zh-tw", "zh-hk", "zh-cn", "en-us", "ja-jp", "ko-kr"} {
		block, ok := file.Keys[lang]
		if !ok || block.Name == "" {
			t.Errorf("%s is missing or has no name", lang)
			continue
		}
		if lang == "en-us" {
			continue
		}
		for text := range used {
			if block.Strings[text] == "" {
				t.Errorf("%s: no translation of %q", lang, text)
			}
		}
		for text, translated := range block.Strings {
			if !used[text] {
				t.Errorf("%s: %q is not used any more", lang, text)
			}
			if marks(text) != marks(translated) {
				t.Errorf("%s: the values of %q differ in %q", lang, text, translated)
			}
		}
	}
}
