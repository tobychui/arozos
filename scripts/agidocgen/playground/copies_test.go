package playground

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestCopiesMatchAGI checks that the files copied from src/mod/agi still
// match their originals below the package clause, so the playground runs
// scripts as ArozOS does. Copy a file again after changing the original.
func TestCopiesMatchAGI(t *testing.T) {
	dir := filepath.Join("..", "..", "..", "src", "mod", "agi")
	if _, err := os.Stat(dir); err != nil {
		t.Skipf("no ArozOS source tree next to the generator: %v", err)
	}
	copies := map[string]string{
		"strings.go":       "agi.strings.go",
		"strings_test.go":  "agi.strings_test.go",
		"polyfill.go":      "agi.polyfill.go",
		"polyfill_test.go": "agi.polyfill_test.go",
		"agi.polyfill.js":  "agi.polyfill.js",
	}
	for copyName, original := range copies {
		mine, err := os.ReadFile(copyName)
		if err != nil {
			t.Fatal(err)
		}
		theirs, err := os.ReadFile(filepath.Join(dir, original))
		if err != nil {
			t.Fatal(err)
		}
		if belowPackage(string(mine)) != belowPackage(string(theirs)) {
			t.Errorf("%s no longer matches src/mod/agi/%s: copy it again", copyName, original)
		}
	}
}

// belowPackage drops a Go file's header comment and package clause; other
// files are returned whole
func belowPackage(src string) string {
	lines := strings.SplitAfter(src, "\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "package ") {
			return strings.Join(lines[i+1:], "")
		}
	}
	return src
}
