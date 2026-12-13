package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// TestLicenseListCoversDependencies fails when a module is added to go.mod
// without rebuilding the list shown in System Settings > Open Source.
func TestLicenseListCoversDependencies(t *testing.T) {
	raw, err := os.ReadFile("web/SystemAO/info/license/licenses.json")
	if err != nil {
		t.Fatalf("read license list: %v", err)
	}
	var list struct {
		Components []struct {
			Name     string
			Category string
			License  string
			Texts    []string
		}
		Texts      map[string]string
		NotShipped []string
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("parse license list: %v", err)
	}

	known := map[string]bool{}
	for _, name := range list.NotShipped {
		known[name] = true
	}
	for _, c := range list.Components {
		known[c.Name] = true
		if c.License == "" || len(c.Texts) == 0 {
			t.Errorf("%s has no license", c.Name)
		}
		for _, id := range c.Texts {
			if list.Texts[id] == "" {
				t.Errorf("%s refers to a missing license text %s", c.Name, id)
			}
		}
	}

	gomod, err := os.ReadFile("go.mod")
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	for _, line := range strings.Split(string(gomod), "\n") {
		fields := strings.Fields(strings.TrimPrefix(strings.TrimSpace(line), "require "))
		if len(fields) < 2 || !strings.HasPrefix(fields[1], "v") || !strings.Contains(fields[0], ".") || strings.Contains(line, "=>") {
			continue
		}
		if !known[fields[0]] {
			t.Errorf("%s is not in the license list: run \"go run .\" in scripts/licensegen", fields[0])
		}
	}
}
