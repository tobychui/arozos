package filesystem

import (
	"os"
	"path/filepath"
	"sort"
	"testing"

	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
)

// Lay out files under root, a "/" separated path each; a trailing "/" makes a folder
func writeTree(t *testing.T, root string, paths []string) {
	t.Helper()
	for _, p := range paths {
		full := filepath.Join(root, filepath.FromSlash(p))
		if p[len(p)-1] == '/' {
			if err := os.MkdirAll(full, 0755); err != nil {
				t.Fatalf("mkdir %s: %v", p, err)
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
			t.Fatalf("mkdir for %s: %v", p, err)
		}
		if err := os.WriteFile(full, []byte("x"), 0644); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
}

// Every file and folder under root, "/" separated
func listCleanupTree(t *testing.T, root string) []string {
	t.Helper()
	found := []string{}
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		if rel == "." {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if info.IsDir() {
			rel += "/"
		}
		found = append(found, rel)
		return nil
	})
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	sort.Strings(found)
	return found
}

func newCleanupTestHandler(root string, hierarchy string, readOnly bool) *FileSystemHandler {
	return &FileSystemHandler{
		UUID:                  "test",
		Path:                  root,
		Hierarchy:             hierarchy,
		ReadOnly:              readOnly,
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction("test", root, hierarchy, readOnly),
	}
}

func TestCleanArozData(t *testing.T) {
	publicTree := []string{
		"docs/report.txt",
		"docs/.metadata/.cache/report.txt.jpg",
		"docs/.metadata/.localver/123/report.txt",
		"docs/deep/a/.metadata/.cache/x.jpg",
		"docs/deep/a/keep.txt",
		".metadata/.cache/docs.jpg",
		".trash/docs/old.txt.1712345678",
		"photos/.trash/notmine.txt",
		"photos/metadata/plain.txt",
		"empty/",
	}
	userTree := []string{
		"users/alice/notes.txt",
		"users/alice/.trash/gone.txt.1712345678",
		"users/alice/music/.metadata/.cache/a.jpg",
		"users/bob/.metadata/.cache/b.jpg",
		"users/bob/work/b.txt",
		"users/README.txt",
	}

	tests := []struct {
		name            string
		hierarchy       string
		tree            []string
		includeMetadata bool
		wantTrash       int
		wantMetadata    int
		wantLeft        []string
	}{
		{
			name:      "trash only on a public drive",
			hierarchy: "public",
			tree:      publicTree,
			wantTrash: 1,
			wantLeft: []string{
				".metadata/", ".metadata/.cache/", ".metadata/.cache/docs.jpg",
				"docs/", "docs/.metadata/", "docs/.metadata/.cache/", "docs/.metadata/.cache/report.txt.jpg",
				"docs/.metadata/.localver/", "docs/.metadata/.localver/123/", "docs/.metadata/.localver/123/report.txt",
				"docs/deep/", "docs/deep/a/", "docs/deep/a/.metadata/", "docs/deep/a/.metadata/.cache/", "docs/deep/a/.metadata/.cache/x.jpg",
				"docs/deep/a/keep.txt", "docs/report.txt",
				"empty/",
				"photos/", "photos/.trash/", "photos/.trash/notmine.txt", "photos/metadata/", "photos/metadata/plain.txt",
			},
		},
		{
			name:            "everything on a public drive",
			hierarchy:       "public",
			tree:            publicTree,
			includeMetadata: true,
			wantTrash:       1,
			wantMetadata:    3,
			wantLeft: []string{
				"docs/", "docs/deep/", "docs/deep/a/", "docs/deep/a/keep.txt", "docs/report.txt",
				"empty/",
				"photos/", "photos/.trash/", "photos/.trash/notmine.txt", "photos/metadata/", "photos/metadata/plain.txt",
			},
		},
		{
			name:            "everything on a user hierarchy drive",
			hierarchy:       "user",
			tree:            userTree,
			includeMetadata: true,
			wantTrash:       1,
			wantMetadata:    2,
			wantLeft: []string{
				"users/", "users/README.txt",
				"users/alice/", "users/alice/music/", "users/alice/notes.txt",
				"users/bob/", "users/bob/work/", "users/bob/work/b.txt",
			},
		},
		{
			name:      "a user hierarchy drive nobody used yet",
			hierarchy: "user",
			tree:      []string{"other/file.txt"},
			wantLeft:  []string{"other/", "other/file.txt"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeTree(t, root, tc.tree)

			result, err := newCleanupTestHandler(root, tc.hierarchy, false).CleanArozData(tc.includeMetadata)
			if err != nil {
				t.Fatalf("CleanArozData: %v", err)
			}
			if result.TrashFolders != tc.wantTrash || result.MetadataFolders != tc.wantMetadata || result.Failed != 0 {
				t.Errorf("result = %+v, want %d trash and %d metadata folders", result, tc.wantTrash, tc.wantMetadata)
			}

			left := listCleanupTree(t, root)
			if len(left) != len(tc.wantLeft) {
				t.Fatalf("left behind:\n%v\nwant:\n%v", left, tc.wantLeft)
			}
			for i := range left {
				if left[i] != tc.wantLeft[i] {
					t.Fatalf("left behind:\n%v\nwant:\n%v", left, tc.wantLeft)
				}
			}
		})
	}
}

func TestCleanArozDataRefusals(t *testing.T) {
	tests := []struct {
		name    string
		fsh     func(root string) *FileSystemHandler
		wantErr error
	}{
		{
			name:    "read only drive",
			fsh:     func(root string) *FileSystemHandler { return newCleanupTestHandler(root, "public", true) },
			wantErr: ErrCleanupReadOnly,
		},
		{
			name: "closed drive",
			fsh: func(root string) *FileSystemHandler {
				fsh := newCleanupTestHandler(root, "public", false)
				fsh.Closed = true
				return fsh
			},
			wantErr: ErrCleanupClosed,
		},
		{
			name:    "no handler",
			fsh:     func(root string) *FileSystemHandler { return nil },
			wantErr: ErrCleanupClosed,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeTree(t, root, []string{".trash/a.txt.1712345678"})

			_, err := tc.fsh(root).CleanArozData(true)
			if err != tc.wantErr {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if _, statErr := os.Stat(filepath.Join(root, ".trash")); statErr != nil {
				t.Errorf("the trash folder was touched: %v", statErr)
			}
		})
	}
}
