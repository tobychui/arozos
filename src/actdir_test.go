package main

import (
	"os"
	"path/filepath"
	"testing"

	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
)

// A name whose earlier account left files behind must not go to a stranger,
// but the empty folders every account gets are nothing to keep
func TestActDirFolderHasFiles(t *testing.T) {
	root := t.TempDir()
	fsh := &filesystem.FileSystemHandler{
		UUID:                  "user",
		Hierarchy:             "user",
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction("user", root, "user", false),
	}
	for _, folder := range []string{"empty/Desktop", "full/Desktop/deep"} {
		if err := os.MkdirAll(filepath.Join(root, "users", filepath.FromSlash(folder)), 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "users", "full", "Desktop", "deep", "note.txt"), []byte("mine"), 0644); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]bool{"empty": false, "full": true, "nobody": false} {
		if got := actDirFolderHasFiles(fsh, name); got != want {
			t.Errorf("%s: got %v, want %v", name, got, want)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "users", "nobody")); err == nil {
		t.Error("looking for files made a folder")
	}
}

func TestManagedByDirectoryWithoutActDir(t *testing.T) {
	if authAgent == nil {
		t.Skip("no accounts in this test run")
	}
	if managedByDirectory("anybody") {
		t.Error("an account is managed although this server joined nothing")
	}
}
