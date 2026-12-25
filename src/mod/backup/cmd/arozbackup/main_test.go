package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
)

func runCLI(args ...string) (code int, stdout, stderr string) {
	var out, errOut bytes.Buffer
	code = run(context.Background(), args, &out, &errOut)
	return code, out.String(), errOut.String()
}

// makeBackup creates a location holding a manifest, as a backup job would.
func makeBackup(t *testing.T, kind backup.Kind, label string) (dir string, m *backup.Manifest) {
	t.Helper()
	dir = t.TempDir()
	tree, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer tree.Close()
	m, err = backup.NewManifest(kind, "arozbackup test")
	if err != nil {
		t.Fatal(err)
	}
	m.Label = label
	if err := backup.WriteManifest(context.Background(), tree, m); err != nil {
		t.Fatal(err)
	}
	return dir, m
}

func writeManifest(t *testing.T, data string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".arozbackup"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".arozbackup", "manifest.json"), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestUsage(t *testing.T) {
	tests := []struct {
		args     []string
		code     int
		inStdout string
		inStderr string
	}{
		{nil, exitUsage, "", "Commands:"},
		{[]string{"help"}, exitOK, "Commands:", ""},
		{[]string{"--help"}, exitOK, "info", ""},
		{[]string{"frobnicate"}, exitUsage, "", `unknown command "frobnicate"`},
		{[]string{"info"}, exitUsage, "", "Usage: arozbackup info"},
		{[]string{"info", "a", "b"}, exitUsage, "", "Usage: arozbackup info"},
		{[]string{"info", "-h"}, exitOK, "", "Usage: arozbackup info"},
		{[]string{"info", "-nope", "x"}, exitUsage, "", "flag provided but not defined"},
	}
	for _, tt := range tests {
		code, out, errOut := runCLI(tt.args...)
		if code != tt.code || !strings.Contains(out, tt.inStdout) || !strings.Contains(errOut, tt.inStderr) {
			t.Errorf("arozbackup %q = %d\nstdout: %s\nstderr: %s", tt.args, code, out, errOut)
		}
	}
}

func TestVersion(t *testing.T) {
	for _, args := range [][]string{{"version"}, {"--version"}} {
		code, out, _ := runCLI(args...)
		if code != exitOK || !strings.Contains(out, "arozbackup "+backup.Version) || !strings.Contains(out, "format") {
			t.Errorf("arozbackup %q = %d, %q", args, code, out)
		}
	}
	version = "9.9.9"
	defer func() { version = "" }()
	if _, out, _ := runCLI("version"); !strings.Contains(out, "arozbackup 9.9.9") {
		t.Errorf("build-time version not shown: %q", out)
	}
}

func TestInfo(t *testing.T) {
	dir, m := makeBackup(t, backup.KindRepository, "Nightly photos")
	code, out, errOut := runCLI("info", dir)
	if code != exitOK {
		t.Fatalf("info = %d, stderr %q", code, errOut)
	}
	for _, want := range []string{"versioned backups", "Nightly photos", m.ID, "version 1", "arozbackup test"} {
		if !strings.Contains(out, want) {
			t.Errorf("info output lacks %q:\n%s", want, out)
		}
	}
}

func TestInfoJSON(t *testing.T) {
	dir, m := makeBackup(t, backup.KindMirror, "")
	code, out, _ := runCLI("info", "-json", dir)
	if code != exitOK {
		t.Fatalf("info -json = %d", code)
	}
	var res infoResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("output is not JSON: %v\n%s", err, out)
	}
	if res.Status != "ok" || res.Manifest == nil || res.Manifest.ID != m.ID || res.Reader.Format != backup.FormatVersion {
		t.Fatalf("info -json = %+v", res)
	}
}

func TestInfoNotABackup(t *testing.T) {
	dir := t.TempDir()
	code, _, errOut := runCLI("info", dir)
	if code != exitNotBackup || !strings.Contains(errOut, "No backup found") {
		t.Fatalf("info on an empty folder = %d, %q", code, errOut)
	}
	code, out, _ := runCLI("info", "-json", dir)
	if code != exitNotBackup || !strings.Contains(out, `"notABackup"`) {
		t.Fatalf("info -json on an empty folder = %d, %q", code, out)
	}
}

func TestInfoTooNew(t *testing.T) {
	dir := writeManifest(t, `{"format":"arozbackup","version":4,"minReader":3,"kind":"hologram",`+
		`"id":"0123456789abcdef0123456789abcdef","created":"2031-01-01T00:00:00Z","createdBy":"arozbackup 5.0"}`)
	code, out, _ := runCLI("info", dir)
	if code != exitFailed || !strings.Contains(out, "made by a newer version") || !strings.Contains(out, "hologram") {
		t.Fatalf("info on a too-new backup = %d, %q", code, out)
	}
	code, out, _ = runCLI("info", "-json", dir)
	if code != exitFailed || !strings.Contains(out, `"tooNew"`) {
		t.Fatalf("info -json on a too-new backup = %d, %q", code, out)
	}
}

func TestInfoDamaged(t *testing.T) {
	dir := writeManifest(t, `{"format":"arozbackup","version":1`)
	code, _, errOut := runCLI("info", dir)
	if code != exitFailed || !strings.Contains(errOut, "damaged") {
		t.Fatalf("info on a damaged manifest = %d, %q", code, errOut)
	}
}

func TestInfoBadLocations(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		location string
		inStderr string
	}{
		{filepath.Join(t.TempDir(), "missing"), "does not exist"},
		{file, "is a file"},
		{"sftp://user:pw@host/backups", "do not put the password in the location"},
		{"S3://bucket/x", "give the access key id and the secret key"},
		{"smb://user@host/", "give the share name"},
		{"gopher://x", "unknown location type"},
	}
	t.Setenv("AWS_ACCESS_KEY_ID", "")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "")
	t.Setenv(envTargetPassword, "")
	for _, tt := range tests {
		code, _, errOut := runCLI("info", tt.location)
		if code != exitFailed || !strings.Contains(errOut, tt.inStderr) {
			t.Errorf("info %q = %d, %q, want failure mentioning %q", tt.location, code, errOut, tt.inStderr)
		}
	}
}

func TestInfoDoesNotWrite(t *testing.T) {
	dir, _ := makeBackup(t, backup.KindMirror, "")
	before := listAll(t, dir)
	runCLI("info", dir)
	runCLI("info", "-json", dir)
	if after := listAll(t, dir); after != before {
		t.Fatalf("info changed the location:\nbefore %s\nafter  %s", before, after)
	}
}

func listAll(t *testing.T, dir string) string {
	t.Helper()
	var b strings.Builder
	err := filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		fmt.Fprintf(&b, "%s:%d:%d;", p, fi.Size(), fi.ModTime().UnixNano())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return b.String()
}
