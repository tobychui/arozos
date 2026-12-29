package main

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestWhoMayUseMCP(t *testing.T) {
	for modules, want := range map[string]bool{
		"":                        false,
		"Photo, Music":            false,
		"Agents":                  true,
		"Photo, System Setting":   true,
		"Agents, System Settings": true,
		"System Settings":         false, //Not a module
	} {
		got := mayUseMCP(func(module string) bool { return slices.Contains(strings.Split(modules, ", "), module) })
		if got != want {
			t.Errorf("with %q: %v", modules, got)
		}
	}
}

// The MCP page translates messages of the server by their text.
func TestMCPPageKnowsTheServerMessages(t *testing.T) {
	html, err := os.ReadFile(filepath.Join("web", "SystemAO", "advance", "mcpservers.html"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(filepath.Join("mod", "aiservers", "mcp", "registry.go"))
	if err != nil {
		t.Fatal(err)
	}
	table := string(html)
	table = table[strings.Index(table, "var INPUT = {"):]
	table = table[:strings.Index(table, "};")]
	lines := regexp.MustCompile(`"([^"]+)": "[a-z]+"`).FindAllStringSubmatch(table, -1)
	if len(lines) < 5 {
		t.Fatalf("only %d messages found", len(lines))
	}
	for _, line := range lines {
		if !strings.Contains(string(source), `"`+line[1]+`"`) {
			t.Errorf("the server never says %q", line[1])
		}
	}
}
