package backup_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// The import rules that keep the backup engine isolated from the rest of
// ArozOS, so the restore command stays a small program that builds and runs
// without a server:
//
//  1. The engine (every package except manager/) imports no ArozOS package
//     outside mod/backup, and never the manager. The manager is the ArozOS
//     side (users, schedules, endpoints) and may import anything.
//  2. Nothing imports the standard "log" package: libraries log through the
//     *slog.Logger their host passes in.
//  3. Core packages (everything except backend implementations, the
//     conformance suite and commands) never import a backend implementation
//     or a command, and use only the standard library and the allowed
//     modules below. A program that only needs local backups therefore never
//     compiles a remote protocol.
//  4. Core packages and backend implementations do not import "testing";
//     only the conformance suite does.

const modulePath = "imuslab.com/arozos/mod/backup"

// coreModules are the third-party modules core packages may import.
var coreModules = []string{
	"github.com/klauspost/compress",
	"github.com/klauspost/reedsolomon",
	"golang.org/x/crypto",
}

type pkgImports struct {
	rel     string          // directory relative to the module root, "" for the root
	imports map[string]bool // non-test imports
}

func loadPackages(t *testing.T) []pkgImports {
	t.Helper()
	pkgs := map[string]map[string]bool{}
	fset := token.NewFileSet()
	err := filepath.WalkDir(".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if p != "." && (strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_") || name == "testdata" || name == "dist") {
				return fs.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, p, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		rel := filepath.ToSlash(filepath.Dir(p))
		if rel == "." {
			rel = ""
		}
		if pkgs[rel] == nil {
			pkgs[rel] = map[string]bool{}
		}
		for _, imp := range f.Imports {
			ip, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return err
			}
			pkgs[rel][ip] = true
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var out []pkgImports
	for rel, imps := range pkgs {
		out = append(out, pkgImports{rel: rel, imports: imps})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rel < out[j].rel })
	return out
}

func isStdlib(ip string) bool {
	first, _, _ := strings.Cut(ip, "/")
	return !strings.Contains(first, ".")
}

// role of a package directory.
func role(rel string) string {
	switch {
	case rel == "backend/backendtest":
		return "conformance"
	case strings.HasPrefix(rel, "backend/"):
		return "backend"
	case rel == "cmd" || strings.HasPrefix(rel, "cmd/"):
		return "command"
	case rel == "manager" || strings.HasPrefix(rel, "manager/"):
		return "manager"
	}
	return "core"
}

func roleOfImport(ip string) (string, bool) {
	if ip == modulePath {
		return "core", true
	}
	if rel, ok := strings.CutPrefix(ip, modulePath+"/"); ok {
		return role(rel), true
	}
	return "", false
}

func TestImportBoundaries(t *testing.T) {
	pkgs := loadPackages(t)
	if len(pkgs) < 5 {
		t.Fatalf("found only %d packages; is the test running from mod/backup?", len(pkgs))
	}
	for _, p := range pkgs {
		name := path.Join(modulePath, p.rel)
		r := role(p.rel)
		if r == "manager" {
			continue
		}
		for ip := range p.imports {
			impRole, inEngine := roleOfImport(ip)
			if strings.HasPrefix(ip, "imuslab.com/arozos") && (!inEngine || impRole == "manager") {
				t.Errorf("%s imports %s: the backup engine must not depend on the rest of ArozOS", name, ip)
			}
			if ip == "log" {
				t.Errorf("%s imports the standard log package: take a *slog.Logger from the host", name)
			}
			if ip == "testing" && r != "conformance" && r != "command" {
				t.Errorf("%s imports testing outside a _test.go file", name)
			}
			if r != "core" {
				continue
			}
			if inEngine {
				if impRole != "core" {
					t.Errorf("core package %s imports %s (%s): core packages must stay free of backends and commands", name, ip, impRole)
				}
				continue
			}
			if isStdlib(ip) {
				continue
			}
			allowed := false
			for _, m := range coreModules {
				if ip == m || strings.HasPrefix(ip, m+"/") {
					allowed = true
				}
			}
			if !allowed {
				t.Errorf("core package %s imports %s, which is not in the allowed module list", name, ip)
			}
		}
	}
}

func TestRoles(t *testing.T) {
	tests := map[string]string{
		"":                    "core",
		"backend":             "core",
		"internal/names":      "core",
		"source/localdir":     "core",
		"backend/local":       "backend",
		"backend/faulty":      "backend",
		"backend/backendtest": "conformance",
		"cmd/arozbackup":      "command",
		"manager":             "manager",
		"manager/store":       "manager",
	}
	for rel, want := range tests {
		if got := role(rel); got != want {
			t.Errorf("role(%q) = %q, want %q", rel, got, want)
		}
	}
}
