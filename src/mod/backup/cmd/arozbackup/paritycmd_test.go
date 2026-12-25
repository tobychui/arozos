package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/parity"
)

// paritySet makes a synced set of three data drives and one parity drive
// in folders, the way ArozOS would, and returns the folders and files.
func paritySet(t *testing.T) (data []string, par string, want map[string][]byte) {
	t.Helper()
	ctx := context.Background()
	want = map[string][]byte{}
	var nd, np []parity.NewDrive
	for i := range 3 {
		dir := t.TempDir()
		data = append(data, dir)
		for j, name := range []string{"photos/a.jpg", "b.txt", "deep/er/c.bin"} {
			b := randomBytes(byte(10*i+j), 9000*(j+1)+i*333)
			p := filepath.Join(dir, filepath.FromSlash(name))
			os.MkdirAll(filepath.Dir(p), 0o755)
			if err := os.WriteFile(p, b, 0o644); err != nil {
				t.Fatal(err)
			}
			want[filepath.Join(dir, filepath.FromSlash(name))] = b
		}
		tr, err := local.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { tr.Close() })
		nd = append(nd, parity.NewDrive{Tree: tr, Label: "Disk " + string(rune('A'+i))})
	}
	par = t.TempDir()
	tr, err := local.Open(par)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tr.Close() })
	np = append(np, parity.NewDrive{Tree: tr})
	set, err := parity.Create(ctx, cliOptions(), nd, np, parity.CreateOptions{BlockSize: 4096, Label: "Media"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := set.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	return data, par, want
}

func checkFiles(t *testing.T, want map[string][]byte) {
	t.Helper()
	for p, b := range want {
		got, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("%s: %v", p, err)
		}
		if !bytes.Equal(got, b) {
			t.Fatalf("%s differs from the original", p)
		}
	}
}

func TestParityStatusAndInfo(t *testing.T) {
	data, par, _ := paritySet(t)
	before := listAll(t, data[0]) + listAll(t, par)
	code, out, errOut := runCLI("parity", "status", par, data[2], data[0])
	if code != exitOK {
		t.Fatalf("status: %d %s", code, errOut)
	}
	for _, s := range []string{"Label:       Media", "9 files", `data 2 "Disk B"`, "missing", "1 drive is missing", data[2]} {
		if !strings.Contains(out, s) {
			t.Errorf("status lacks %q:\n%s", s, out)
		}
	}
	code, out, _ = runCLI("parity", "status", "-json", data[0], data[1], data[2], par)
	var st parity.Status
	if code != exitOK || json.Unmarshal([]byte(out), &st) != nil || st.Files != 9 || len(st.Drives) != 4 {
		t.Fatalf("status -json: %d %s", code, out)
	}
	code, out, _ = runCLI("info", data[1])
	if code != exitOK || !strings.Contains(out, "data drive 2 of a set with 3 data drives and 1 parity drive") {
		t.Errorf("info of a data drive: %d\n%s", code, out)
	}
	if after := listAll(t, data[0]) + listAll(t, par); after != before {
		t.Error("status or info changed a drive")
	}
	if code, _, _ := runCLI("parity", "status", t.TempDir()); code != exitNotBackup {
		t.Errorf("status of an empty folder: exit %d", code)
	}
}

func TestParityFixAndScrub(t *testing.T) {
	data, par, want := paritySet(t)
	all := append(append([]string(nil), data...), par)
	os.Remove(filepath.Join(data[1], "b.txt"))
	code, out, errOut := runCLI(append([]string{"parity", "fix"}, all...)...)
	if code != exitOK || !strings.Contains(out, "data drive 2: b.txt") {
		t.Fatalf("fix: %d\n%s%s", code, out, errOut)
	}
	checkFiles(t, want)

	rot(t, filepath.Join(data[0], "deep", "er", "c.bin"), 5000)
	code, out, _ = runCLI(append([]string{"parity", "scrub"}, all...)...)
	if code != exitFailed || !strings.Contains(out, "deep/er/c.bin: 1 damaged block") {
		t.Fatalf("scrub over damage: %d\n%s", code, out)
	}
	code, out, _ = runCLI(append([]string{"parity", "fix", "-json"}, all...)...)
	var fr parity.FixResult
	if code != exitOK || json.Unmarshal([]byte(out), &fr) != nil || len(fr.Repaired) != 1 {
		t.Fatalf("fix after the scrub: %d %s", code, out)
	}
	checkFiles(t, want)

	rot(t, filepath.Join(data[2], "photos", "a.jpg"), 10)
	code, out, _ = runCLI(append([]string{"parity", "scrub", "-repair"}, all...)...)
	if code != exitOK || !strings.Contains(out, "Repaired") {
		t.Fatalf("scrub -repair: %d\n%s", code, out)
	}
	checkFiles(t, want)
	// A scrub needs every drive.
	if code, _, errOut := runCLI("parity", "scrub", data[0], par); code != exitFailed || !strings.Contains(errOut, "not connected") {
		t.Errorf("scrub without every drive: %d %s", code, errOut)
	}
}

func TestParityRebuildCommand(t *testing.T) {
	data, par, want := paritySet(t)
	os.RemoveAll(data[1])
	fresh := t.TempDir()
	code, out, errOut := runCLI("parity", "rebuild", "-data", "2", "-to", fresh, data[0], data[2], par)
	if code != exitOK || !strings.Contains(out, "is now data 2 of the set") {
		t.Fatalf("rebuild: %d\n%s%s", code, out, errOut)
	}
	for p, b := range want {
		if strings.HasPrefix(p, data[1]) {
			delete(want, p)
			want[fresh+strings.TrimPrefix(p, data[1])] = b
		}
	}
	checkFiles(t, want)
	if code, _, errOut := runCLI("parity", "status", data[0], fresh, data[2], par); code != exitOK {
		t.Fatalf("status with the new drive: %s", errOut)
	}
	// The replacement must be empty, or the same drive.
	if code, _, errOut := runCLI("parity", "rebuild", "-parity", "1", "-to", data[0], fresh, data[2]); code == exitOK {
		t.Errorf("rebuilt onto a drive of the set: %s", errOut)
	}
	if code, _, _ := runCLI("parity", "rebuild", "-to", t.TempDir(), data[0]); code != exitUsage {
		t.Errorf("rebuild without a drive number: exit %d", code)
	}
}
