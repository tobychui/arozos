package repo

import (
	"bytes"
	"context"
	"flag"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/repo/crypto"
)

// go test ./mod/backup/repo -run TestFixtures -update rewrites the
// fixtures. Do that only for a new format version: the point of the
// fixtures is that today's code reads repositories written by older code.
var update = flag.Bool("update", false, "rewrite the repository fixtures in testdata")

const fixturePassphrase = "fixture passphrase"

// fixtureFiles is what the fixtures hold: snapshot 1 is the first map,
// snapshot 2 the second.
func fixtureFiles() (first, second map[string][]byte) {
	first = map[string][]byte{
		"readme.txt":        []byte("ArozOS backup fixture\n"),
		"docs/notes.md":     text(5, 20000),
		"photos/random.bin": random(6, 90000),
		"empty":             {},
	}
	second = map[string][]byte{
		"readme.txt":        []byte("ArozOS backup fixture, second version\n"),
		"docs/notes.md":     first["docs/notes.md"],
		"photos/random.bin": first["photos/random.bin"],
		"docs/new.txt":      []byte("added in the second snapshot"),
	}
	return
}

func writeFixture(t *testing.T, dir, pass string) {
	t.Helper()
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := local.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	cr, err := Create(context.Background(), store, CreateOptions{
		Label: "fixture", Passphrase: pass, Argon2: fastArgon, Chunker: smallChunks, PackSize: 1 << 20,
		Clock: func() time.Time { return baseTime },
	})
	if err != nil {
		t.Fatal(err)
	}
	if cr.RecoveryKit != "" {
		if err := os.WriteFile(dir+".kit", []byte(cr.RecoveryKit), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	first, second := fixtureFiles()
	src := t.TempDir()
	writeTree(t, src, first)
	c := &clock{baseTime}
	s1 := runBackup(t, cr.Repo, src, c, BackupOptions{Label: "Fixture", Source: "user:/Fixture"}).Snapshot
	os.Remove(filepath.Join(src, "empty"))
	writeTree(t, src, map[string][]byte{"readme.txt": second["readme.txt"], "docs/new.txt": second["docs/new.txt"]})
	later := baseTime.Add(time.Hour)
	os.Chtimes(filepath.Join(src, "readme.txt"), later, later)
	c.add(24 * time.Hour)
	runBackup(t, cr.Repo, src, c, BackupOptions{Label: "Fixture", Source: "user:/Fixture"})
	if err := cr.Repo.Pin(context.Background(), s1.ID, "fixture", c.now()); err != nil {
		t.Fatal(err)
	}
}

// copyDir copies a fixture so reading it can never change the original.
func copyDir(t *testing.T, from string) string {
	t.Helper()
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

func TestFixtures(t *testing.T) {
	for _, tt := range []struct{ name, pass string }{{"plain", ""}, {"encrypted", fixturePassphrase}} {
		t.Run(tt.name, func(t *testing.T) {
			dir := filepath.Join("testdata", tt.name)
			if *update {
				writeFixture(t, dir, tt.pass)
			}
			ctx := context.Background()
			store, err := local.Open(copyDir(t, dir))
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			r, err := Open(ctx, store)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if tt.pass != "" {
				kit, err := os.ReadFile(dir + ".kit")
				if err != nil {
					t.Fatal(err)
				}
				id, key, err := crypto.ParseRecoveryKit(string(kit))
				if err != nil {
					t.Fatal(err)
				}
				if err := r.Unlock(ctx, crypto.Secret{Recovery: key}, id); err != nil {
					t.Fatalf("unlock with the kit: %v", err)
				}
				r, _ = Open(ctx, store)
				if err := r.Unlock(ctx, crypto.Secret{Passphrase: tt.pass}, ""); err != nil {
					t.Fatalf("unlock with the passphrase: %v", err)
				}
			}
			snaps, err := r.Snapshots(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if len(snaps) != 2 || !snaps[0].Pinned || snaps[1].Pinned {
				t.Fatalf("%d snapshots, pins %v", len(snaps), snaps)
			}
			if !snaps[0].Time.Equal(baseTime) || snaps[1].Label != "Fixture" || snaps[1].Source != "user:/Fixture" {
				t.Errorf("snapshot fields %+v", snaps[1])
			}
			first, second := fixtureFiles()
			for i, want := range []map[string][]byte{first, second} {
				dst, _ := restoreTo(t, r, snaps[i], RestoreOptions{})
				sameTree(t, readTree(t, dst), want)
			}
			n, err := r.Lookup(ctx, snaps[1], "readme.txt")
			if err != nil {
				t.Fatal(err)
			}
			var buf bytes.Buffer
			if _, err := r.WriteFile(ctx, n, &buf); err != nil || !bytes.Equal(buf.Bytes(), second["readme.txt"]) {
				t.Errorf("readme.txt: %q %v", buf.Bytes(), err)
			}
			res, err := r.Check(ctx, testOpts(nil), CheckOptions{ReadData: 1})
			if err != nil || !res.Clean() {
				t.Errorf("check: %+v %v", res, err)
			}
		})
	}
}
