package main

import (
	"bytes"
	"context"
	"encoding/json"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/mirror"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/source/localdir"
)

// rot changes a byte of a file and keeps its time.
func rot(t *testing.T, p string, at int) {
	t.Helper()
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	b[at] ^= 1
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
}

func randomBytes(seed byte, n int) []byte {
	r := rand.New(rand.NewChaCha8([32]byte{seed}))
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(r.Uint32())
	}
	return b
}

func TestRepairMirrorCommand(t *testing.T) {
	ctx := context.Background()
	e := newCLIEnv(t, "")
	if code, out, _ := runCLI("repair", e.dst); code != exitOK || !strings.Contains(out, "No backup run has finished") {
		t.Errorf("before the first run: %d %s", code, out)
	}
	tree, _ := local.Open(e.dst)
	defer tree.Close()
	tg, err := mirror.Open(ctx, tree)
	if err != nil {
		t.Fatal(err)
	}
	st := mirror.DefaultSettings(mirror.ModeMirror)
	st.Recovery = 10
	if err := tg.UpdateSettings(ctx, st, &backup.Options{}); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"a.txt", "docs/b.txt", "docs/c.txt"} {
		e.write(n, strings.Repeat("the content of "+n+" ", 2000))
	}
	e.mustBackup()
	if code, out, _ := runCLI("info", e.dst); code != exitOK || !strings.Contains(out, "Self-repair:   10%") || !strings.Contains(out, "Recovery records: 1") {
		t.Errorf("info: %s", out)
	}
	if code, out, _ := runCLI("repair", e.dst); code != exitOK || !strings.Contains(out, "No damage found") {
		t.Errorf("nothing to do: %d %s", code, out)
	}

	want := e.read("docs/b.txt")
	rot(t, filepath.Join(e.dst, "docs", "b.txt"), 3000)
	os.WriteFile(filepath.Join(e.dst, ".arozbackup", "manifest.json"), []byte("{}"), 0o644)
	os.WriteFile(filepath.Join(e.dst, filepath.FromSlash(mirror.SettingsName)), nil, 0o644)
	if code, _, errOut := runCLI("info", e.dst); code != exitFailed || !strings.Contains(errOut, "arozbackup repair") {
		t.Errorf("info with a damaged manifest: %d %s", code, errOut)
	}
	code, out, errOut := runCLI("repair", e.dst)
	if code != exitOK || !strings.Contains(out, "1 rebuilt from the recovery records") || !strings.Contains(out, "manifest.json") ||
		!strings.Contains(out, "settings.json") || !strings.Contains(out, "Everything was repaired") {
		t.Errorf("repair: %d %s %s", code, out, errOut)
	}
	if e.read("docs/b.txt") != want {
		t.Error("the file is still damaged")
	}

	// Without records: from the original folder, which is as good as a
	// second mirror.
	if err := os.RemoveAll(filepath.Join(e.dst, ".arozbackup", "recovery")); err != nil {
		t.Fatal(err)
	}
	st.Recovery = 0
	tg.UpdateSettings(ctx, st, &backup.Options{})
	rot(t, filepath.Join(e.dst, "docs", "b.txt"), 0)
	os.Remove(filepath.Join(e.dst, "a.txt"))
	if code, out, _ := runCLI("repair", "-quick", e.dst); code != exitPartial || !strings.Contains(out, "1 not repaired") || !strings.Contains(out, "read 0 of them") {
		t.Errorf("quick: %d %s", code, out)
	}
	code, out, _ = runCLI("repair", "-json", "-from", e.src, e.dst)
	var got repairOutput
	if err := json.Unmarshal([]byte(out), &got); err != nil || code != exitOK || got.Mirror == nil || got.Mirror.Fetched != 2 {
		t.Errorf("from the source: %d %s", code, out)
	}
	if e.read("docs/b.txt") != want {
		t.Error("the file is still damaged")
	}
	for _, args := range [][]string{{}, {"-share", "2", e.dst}, {"-from", e.dst, e.dst}} {
		if code, _, _ := runCLI(append([]string{"repair"}, args...)...); code != exitUsage {
			t.Errorf("repair %q = %d", args, code)
		}
	}
	if code, _, _ := runCLI("repair", t.TempDir()); code != exitNotBackup {
		t.Errorf("an empty folder: %d", code)
	}
}

// versioned makes an encrypted versioned backup with recovery records.
func versioned(t *testing.T, recoveryPercent int) (dir, src string) {
	t.Helper()
	ctx := context.Background()
	dir, src = t.TempDir(), t.TempDir()
	for i, n := range []string{"one.bin", "two.bin", "three.bin"} {
		if err := os.WriteFile(filepath.Join(src, n), randomBytes(byte(i+1), 900_000), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	store, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	made, err := repo.Create(ctx, store, repo.CreateOptions{
		Passphrase: "secret", Argon2: crypto.Argon2Params{Time: 1, Memory: 8192, Threads: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	from, err := localdir.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	defer from.Close()
	opts := &backup.Options{LockWait: time.Millisecond, CacheDir: t.TempDir()}
	if _, err := made.Repo.Backup(ctx, from, opts, repo.BackupOptions{Recovery: recoveryPercent}); err != nil {
		t.Fatal(err)
	}
	return dir, src
}

func objectsIn(t *testing.T, dir, pattern string) []string {
	t.Helper()
	out, err := filepath.Glob(filepath.Join(dir, ".arozbackup", filepath.FromSlash(pattern)))
	if err != nil || len(out) == 0 {
		t.Fatalf("nothing matches %s (%v)", pattern, err)
	}
	return out
}

func TestRepairVersionedCommand(t *testing.T) {
	noPrompt(t)
	dir, src := versioned(t, 10)
	pass := passFile(t, "secret")
	pack := objectsIn(t, dir, "data/*/*.pack")[0]
	good, err := os.ReadFile(pack)
	if err != nil {
		t.Fatal(err)
	}
	second := t.TempDir()
	if err := os.CopyFS(second, os.DirFS(dir)); err != nil {
		t.Fatal(err)
	}

	rot(t, pack, 70_000)
	if code, out, _ := runCLI("check", "-read-all", "-password-file", pass, dir); code != exitFailed || !strings.Contains(out, "arozbackup repair") || !strings.Contains(out, "Recovery records") {
		t.Errorf("check: %d %s", code, out)
	}
	// Records need no key.
	if code, out, errOut := runCLI("repair", "-no-key", dir); code != exitOK || !strings.Contains(out, "1 repaired") {
		t.Errorf("repair without the key: %d %s %s", code, out, errOut)
	}
	if now, _ := os.ReadFile(pack); !bytes.Equal(now, good) {
		t.Error("the pack is still damaged")
	}

	// A damaged key has to be repaired before the passphrase opens it.
	for _, k := range objectsIn(t, dir, "keys/*.key") {
		rot(t, k, 100)
	}
	if code, _, _ := runCLI("snapshots", "-password-file", pass, dir); code == exitOK {
		t.Error("the damaged key opens the backup")
	}
	if code, out, errOut := runCLI("repair", "-password-file", pass, dir); code != exitOK || !strings.Contains(out, ".key") || !strings.Contains(out, "Everything was repaired") {
		t.Errorf("repair with damaged keys: %d %s %s", code, out, errOut)
	}
	if code, _, errOut := runCLI("repair", "-password-file", passFile(t, "wrong"), dir); code != exitFailed || !strings.Contains(errOut, "wrong passphrase") {
		t.Errorf("wrong passphrase: %d %s", code, errOut)
	}

	// More damage than the records can take: from the second backup.
	os.RemoveAll(filepath.Join(dir, ".arozbackup", "recovery"))
	for _, p := range objectsIn(t, dir, "data/*/*.pack") {
		os.Remove(p)
	}
	for _, k := range objectsIn(t, dir, "keys/*.key") {
		os.Remove(k)
	}
	code, out, errOut := runCLI("repair", "-password-file", pass, "-from", second, dir)
	if code != exitOK || !strings.Contains(out, "copied from the second backup") {
		t.Errorf("repair from the second backup: %d %s %s", code, out, errOut)
	}
	to := t.TempDir()
	if code, _, errOut := runCLI("restore", "-password-file", pass, "-to", to, dir, "latest"); code != exitOK {
		t.Fatalf("restore: %d %s", code, errOut)
	}
	for _, n := range []string{"one.bin", "two.bin", "three.bin"} {
		a, _ := os.ReadFile(filepath.Join(src, n))
		b, err := os.ReadFile(filepath.Join(to, n))
		if err != nil || !bytes.Equal(a, b) {
			t.Errorf("%s was not restored (%v)", n, err)
		}
	}
	other, _ := versioned(t, 0)
	if code, _, errOut := runCLI("repair", "-password-file", pass, "-from", other, dir); code != exitFailed || !strings.Contains(errOut, "key of its own") {
		t.Errorf("from an unrelated backup: %d %s", code, errOut)
	}
}

// Damage without anything to repair it from: what is lost is listed, and
// the rest still restores.
func TestRepairListsLosses(t *testing.T) {
	noPrompt(t)
	dir, src := versioned(t, 0)
	pass := passFile(t, "secret")
	var largest string
	var size int64
	for _, p := range objectsIn(t, dir, "data/*/*.pack") {
		if i, _ := os.Stat(p); i.Size() > size {
			largest, size = p, i.Size()
		}
	}
	// The middle of the pack is file data, wherever the folder's own blob
	// landed.
	rot(t, largest, int(size/2))
	code, out, errOut := runCLI("repair", "-password-file", pass, dir)
	if code != exitPartial || !strings.Contains(out, "Lost, with the newest snapshot") || !strings.Contains(out, ".bin") || !strings.Contains(out, "Not everything could be repaired") {
		t.Fatalf("repair: %d %s %s", code, out, errOut)
	}
	lost := 0
	to := t.TempDir()
	runCLI("restore", "-password-file", pass, "-to", to, dir, "latest")
	for _, n := range []string{"one.bin", "two.bin", "three.bin"} {
		a, _ := os.ReadFile(filepath.Join(src, n))
		b, err := os.ReadFile(filepath.Join(to, n))
		ok := err == nil && bytes.Equal(a, b)
		if !ok {
			lost++
		}
		if ok == strings.Contains(out, n) {
			t.Errorf("%s restores: %v, but the repair said\n%s", n, ok, out)
		}
	}
	if lost != 1 {
		t.Errorf("one damaged byte cost %d files", lost)
	}
}
