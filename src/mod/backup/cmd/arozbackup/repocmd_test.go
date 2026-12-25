package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"context"

	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo"
)

const fixturePass = "fixture passphrase"

// fixture copies a repository fixture of the repo package into a temp folder.
func fixture(t *testing.T, name string) string {
	t.Helper()
	from := filepath.Join("..", "..", "repo", "testdata", name)
	to := t.TempDir()
	err := filepath.WalkDir(from, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(from, p)
		target := filepath.Join(to, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
	return to
}

func kitFile(t *testing.T) string {
	return filepath.Join("..", "..", "repo", "testdata", "encrypted.kit")
}

func passFile(t *testing.T, pass string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "pass.txt")
	if err := os.WriteFile(p, []byte(pass+"\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// noPrompt makes a test fail instead of waiting for a terminal.
func noPrompt(t *testing.T, answers ...string) {
	t.Helper()
	old := promptPassword
	promptPassword = func(io.Writer, string) (string, error) {
		if len(answers) == 0 {
			return "", errNoSecret
		}
		a := answers[0]
		answers = answers[1:]
		return a, nil
	}
	t.Cleanup(func() { promptPassword = old })
	t.Setenv(envPassword, "")
}

func useUTC(t *testing.T) {
	old := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = old })
}

func TestSnapshotsCommand(t *testing.T) {
	noPrompt(t)
	useUTC(t)
	plain := fixture(t, "plain")
	enc := fixture(t, "encrypted")
	tests := []struct {
		name     string
		args     []string
		code     int
		inStdout []string
		inStderr string
	}{
		{"plain", []string{"snapshots", plain}, exitOK, []string{"2026-12-01 09:00", "2026-12-02 09:00", "Fixture", "pinned"}, ""},
		{"encrypted without key", []string{"snapshots", enc}, exitFailed, nil, "this backup is encrypted"},
		{"wrong passphrase", []string{"snapshots", "-password-file", passFile(t, "nope"), enc}, exitFailed, nil, "wrong passphrase"},
		{"passphrase file", []string{"snapshots", "-password-file", passFile(t, fixturePass), enc}, exitOK, []string{"2026-12-02 09:00"}, ""},
		{"recovery kit", []string{"snapshots", enc, "--recovery-kit", kitFile(t)}, exitOK, []string{"2026-12-02 09:00"}, ""},
		{"not a backup", []string{"snapshots", t.TempDir()}, exitNotBackup, nil, "no backup"},
		{"no location", []string{"snapshots"}, exitUsage, nil, "Usage"},
	}
	for _, tt := range tests {
		code, out, errOut := runCLI(tt.args...)
		if code != tt.code {
			t.Errorf("%s: exit %d, want %d\n%s%s", tt.name, code, tt.code, out, errOut)
		}
		for _, want := range tt.inStdout {
			if !strings.Contains(out, want) {
				t.Errorf("%s: stdout lacks %q:\n%s", tt.name, want, out)
			}
		}
		if !strings.Contains(strings.ToLower(errOut), strings.ToLower(tt.inStderr)) {
			t.Errorf("%s: stderr lacks %q:\n%s", tt.name, tt.inStderr, errOut)
		}
	}
	// The environment variable works too.
	t.Setenv(envPassword, fixturePass)
	if code, _, errOut := runCLI("snapshots", enc); code != exitOK {
		t.Errorf("with %s: %d %s", envPassword, code, errOut)
	}
	// JSON lists both, oldest first.
	code, out, _ := runCLI("snapshots", "-json", plain)
	var list []struct {
		ID     string `json:"id"`
		Label  string `json:"label"`
		Pinned bool   `json:"pinned"`
	}
	if err := json.Unmarshal([]byte(out), &list); err != nil || code != exitOK || len(list) != 2 || !list[0].Pinned || len(list[1].ID) != 64 {
		t.Errorf("snapshots -json: %v %s", err, out)
	}
}

func TestBrowseCommands(t *testing.T) {
	noPrompt(t)
	useUTC(t)
	plain := fixture(t, "plain")
	code, out, errOut := runCLI("ls", plain, "latest")
	if code != exitOK || out != "docs/\nphotos/\nreadme.txt\n" {
		t.Errorf("ls: %d %q %s", code, out, errOut)
	}
	code, out, _ = runCLI("ls", "-r", plain, "latest", "docs")
	if code != exitOK || out != "docs/new.txt\ndocs/notes.md\n" {
		t.Errorf("ls -r docs: %q", out)
	}
	code, out, _ = runCLI("ls", "-l", plain, "latest", "readme.txt")
	if code != exitOK || !strings.Contains(out, "2026-12-01 10:00") || !strings.HasSuffix(out, "readme.txt\n") {
		t.Errorf("ls -l of a file: %q", out)
	}
	if code, _, errOut := runCLI("ls", plain, "latest", "nope"); code != exitFailed || !strings.Contains(errOut, "nope") {
		t.Errorf("ls of a missing folder: %d %s", code, errOut)
	}
	if code, _, errOut := runCLI("ls", plain, "ffff"); code != exitFailed || !strings.Contains(errOut, "no snapshot") {
		t.Errorf("ls of a missing snapshot: %d %s", code, errOut)
	}

	code, out, _ = runCLI("cat", plain, "latest", "readme.txt")
	if code != exitOK || out != "ArozOS backup fixture, second version\n" {
		t.Errorf("cat: %q", out)
	}
	if code, _, _ := runCLI("cat", plain, "latest", "docs"); code != exitFailed {
		t.Error("cat of a folder worked")
	}

	// readme.txt has two versions, so find lists it twice.
	code, out, _ = runCLI("find", plain, "README")
	if code != exitOK || strings.Count(out, "readme.txt") != 2 {
		t.Errorf("find README: %q", out)
	}
	code, out, _ = runCLI("find", plain, "*.md")
	if code != exitOK || strings.Count(out, "\n") != 1 || !strings.Contains(out, "docs/notes.md") {
		t.Errorf("find *.md: %q", out)
	}
	if code, _, _ := runCLI("find", plain, "[bad"); code != exitUsage {
		t.Errorf("a bad pattern: %d", code)
	}

	code, out, errOut = runCLI("diff", plain, "b15f", "latest")
	if code != exitOK || out != "+ docs/new.txt\n- empty\nM readme.txt\n" || !strings.Contains(errOut, "1 added, 1 removed, 1 modified") {
		t.Errorf("diff: %q %q", out, errOut)
	}
}

func TestRestoreCommand(t *testing.T) {
	noPrompt(t)
	enc := fixture(t, "encrypted")
	dst := filepath.Join(t.TempDir(), "out")
	code, out, errOut := runCLI("restore", enc, "latest", "--to", dst, "-recovery-kit", kitFile(t), "-q")
	if code != exitOK || !strings.Contains(out, "Restored 4 files") {
		t.Fatalf("restore: %d %s %s", code, out, errOut)
	}
	b, err := os.ReadFile(filepath.Join(dst, "readme.txt"))
	if err != nil || string(b) != "ArozOS backup fixture, second version\n" {
		t.Errorf("restored readme: %q %v", b, err)
	}
	// Again: everything is already there.
	code, out, _ = runCLI("restore", enc, "latest", "-to", dst, "-recovery-kit", kitFile(t), "-q")
	if code != exitOK || !strings.Contains(out, "4 files already there") {
		t.Errorf("second restore: %s", out)
	}
	// One file of the first snapshot over the second's: kept both.
	code, out, _ = runCLI("restore", enc, "53d6", "-to", dst, "-path", "readme.txt", "-recovery-kit", kitFile(t), "-q")
	if code != exitOK || !strings.Contains(out, "1 file restored under a new name") {
		t.Errorf("restore over a different file: %s", out)
	}
	if _, err := os.Stat(filepath.Join(dst, "readme (2026-12-01).txt")); err != nil {
		t.Errorf("no renamed copy: %v", err)
	}
	if code, _, _ := runCLI("restore", enc, "latest", "-recovery-kit", kitFile(t)); code != exitUsage {
		t.Error("restore without -to worked")
	}
	if code, _, errOut := runCLI("restore", enc, "latest", "-to", enc, "-recovery-kit", kitFile(t)); code != exitFailed || !strings.Contains(errOut, "holds a backup") {
		t.Errorf("restore into the backup: %d %s", code, errOut)
	}
}

func TestCheckCommand(t *testing.T) {
	noPrompt(t)
	plain := fixture(t, "plain")
	code, out, _ := runCLI("check", "-read-all", plain)
	if code != exitOK || !strings.Contains(out, "No damage found") || !strings.Contains(out, "Read 2 packs") {
		t.Errorf("check: %d %s", code, out)
	}
	enc := fixture(t, "encrypted")
	if code, out, _ := runCLI("check", "-no-key", "-read-all", enc); code != exitOK || !strings.Contains(out, "without the key") {
		t.Errorf("check -no-key: %d %s", code, out)
	}
	// Remove the index: check finds it, repair makes it again.
	os.RemoveAll(filepath.Join(plain, ".arozbackup", "index"))
	os.MkdirAll(filepath.Join(plain, ".arozbackup", "index"), 0o755)
	if code, out, _ := runCLI("check", plain); code != exitFailed || !strings.Contains(out, "Damage found") {
		t.Errorf("check without index: %d %s", code, out)
	}
	if code, _, _ := runCLI("check", "-repair", plain); code != exitUsage {
		t.Errorf("check -repair: %d; check changes nothing", code)
	}
	code, out, errOut := runCLI("repair", plain)
	if code != exitOK || !strings.Contains(out, "2 packs were missing from the index") || !strings.Contains(out, "Everything was repaired") {
		t.Errorf("repair: %d %s %s", code, out, errOut)
	}
	if code, out, _ := runCLI("check", "-read-all", plain); code != exitOK || !strings.Contains(out, "No damage found") {
		t.Errorf("check after the repair: %d %s", code, out)
	}
}

func TestKeyCommands(t *testing.T) {
	enc := fixture(t, "encrypted")
	noPrompt(t)
	code, out, _ := runCLI("key", "list", enc)
	if code != exitOK || !strings.Contains(out, "passphrase") || !strings.Contains(out, "recovery kit") {
		t.Errorf("key list: %s", out)
	}
	noPrompt(t, "new one", "new one")
	code, out, errOut := runCLI("key", "passwd", "-password-file", passFile(t, fixturePass), enc)
	if code != exitOK || !strings.Contains(out, "passphrase was changed") {
		t.Fatalf("key passwd: %d %s %s", code, out, errOut)
	}
	noPrompt(t)
	if code, _, _ := runCLI("snapshots", "-password-file", passFile(t, "new one"), enc); code != exitOK {
		t.Error("the new passphrase does not work")
	}
	if code, _, _ := runCLI("snapshots", "-password-file", passFile(t, fixturePass), enc); code != exitFailed {
		t.Error("the old passphrase still works")
	}
	noPrompt(t, "a", "b")
	if code, _, errOut := runCLI("key", "passwd", "-recovery-kit", kitFile(t), enc); code != exitFailed || !strings.Contains(errOut, "differ") {
		t.Errorf("differing passphrases: %d %s", code, errOut)
	}
	noPrompt(t)
	kit := filepath.Join(t.TempDir(), "new.kit")
	code, out, errOut = runCLI("key", "recovery", "-out", kit, "-password-file", passFile(t, "new one"), enc)
	if code != exitOK || !strings.Contains(out, "old kit no longer works") {
		t.Fatalf("key recovery: %d %s %s", code, out, errOut)
	}
	if code, _, _ := runCLI("snapshots", "-recovery-kit", kit, enc); code != exitOK {
		t.Error("the new kit does not work")
	}
	if code, _, _ := runCLI("snapshots", "-recovery-kit", kitFile(t), enc); code != exitFailed {
		t.Error("the old kit still works")
	}
	if code, _, errOut := runCLI("key", "recovery", "-out", kit, "-recovery-kit", kit, enc); code != exitFailed || !strings.Contains(errOut, "exists") {
		t.Errorf("overwriting a kit: %d %s", code, errOut)
	}
	if code, out, _ := runCLI("key", "list", fixture(t, "plain")); code != exitOK || !strings.Contains(out, "not encrypted") {
		t.Errorf("key list of a plain backup: %s", out)
	}
}

func TestInfoRepository(t *testing.T) {
	useUTC(t)
	code, out, _ := runCLI("info", fixture(t, "plain"))
	if code != exitOK || !strings.Contains(out, "versioned backups") || !strings.Contains(out, "Snapshots:  2") || !strings.Contains(out, "Latest:     2026-12-02 09:00") {
		t.Errorf("info plain: %s", out)
	}
	code, out, _ = runCLI("info", fixture(t, "encrypted"))
	if code != exitOK || !strings.Contains(out, "AES-256") || !strings.Contains(out, "Snapshots:  2") || strings.Contains(out, "Latest") {
		t.Errorf("info encrypted: %s", out)
	}
}

func TestServe(t *testing.T) {
	useUTC(t)
	ctx := context.Background()
	tree, err := local.Open(fixture(t, "plain"))
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	r, err := repo.Open(ctx, tree)
	if err != nil {
		t.Fatal(err)
	}
	sfs := newSnapshotFS(r)
	if err := sfs.refresh(ctx, true); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(snapshotHandler(sfs))
	defer srv.Close()
	get := func(p string) (int, string, http.Header) {
		resp, err := http.Get(srv.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b), resp.Header
	}
	code, body, _ := get("/")
	if code != 200 || !strings.Contains(body, "2026-12-02 09.00.00 ") {
		t.Fatalf("top page: %d %s", code, body)
	}
	folder := sfs.names[1]
	code, body, _ = get("/" + folder + "/docs/")
	if code != 200 || !strings.Contains(body, "notes.md") {
		t.Errorf("folder page: %d %s", code, body)
	}
	code, body, h := get("/" + folder + "/readme.txt")
	if code != 200 || body != "ArozOS backup fixture, second version\n" || h.Get("Content-Security-Policy") != "sandbox" {
		t.Errorf("file: %d %q %v", code, body, h)
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/"+folder+"/photos/random.bin", nil)
	req.Header.Set("Range", "bytes=10-19")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusPartialContent || resp.ContentLength != 10 {
		t.Errorf("range: %v %v", err, resp)
	}
	resp.Body.Close()
	if code, _, _ := get("/" + folder + "/../../etc/passwd"); code != 404 {
		t.Errorf("climbing out: %d", code)
	}
	for _, m := range []string{http.MethodPut, http.MethodDelete, "MKCOL", "MOVE", "PROPPATCH"} {
		req, _ := http.NewRequest(m, srv.URL+"/"+folder+"/readme.txt", strings.NewReader("x"))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode < 400 {
			t.Errorf("%s was accepted: %d", m, resp.StatusCode)
		}
	}
	// WebDAV listing.
	req, _ = http.NewRequest("PROPFIND", srv.URL+"/"+folder+"/", nil)
	req.Header.Set("Depth", "1")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 207 || !strings.Contains(string(b), "readme.txt") {
		t.Errorf("PROPFIND: %d %s", resp.StatusCode, b)
	}
	if _, err := sfs.OpenFile(ctx, "/"+folder+"/readme.txt", os.O_RDWR, 0); !errors.Is(err, os.ErrPermission) {
		t.Errorf("writable open = %v", err)
	}
}

// A web page that points a name of its own at this computer gets nothing.
func TestServeLocalOnly(t *testing.T) {
	h := localOnly(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	for host, want := range map[string]int{
		"127.0.0.1:8099": 200, "localhost:8099": 200, "LOCALHOST": 200, "[::1]:8099": 200, "127.0.0.1": 200,
		"evil.example:8099": 403, "evil.example": 403, "192.168.1.5:8099": 403, "": 403, "localhost.evil.example": 403,
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Errorf("host %q: %d, want %d", host, w.Code, want)
		}
	}
}
