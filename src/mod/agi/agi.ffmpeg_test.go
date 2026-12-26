package agi

import (
	"os"
	"path/filepath"
	"testing"

	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
)

func TestDeliverConvertedFile(t *testing.T) {
	drive := t.TempDir()
	fsh := &filesystem.FileSystemHandler{
		UUID:                  "t",
		FileSystemAbstraction: localfs.NewLocalFileSystemAbstraction("t", drive+"/", "public", false),
	}

	tests := []struct {
		name     string
		buffered bool   //the converted file is there
		target   string //relative to the drive
		wantErr  bool
	}{
		{"delivered", true, "song.mp3", false},
		{"folder missing on the drive", true, "not_there/song.mp3", true},
		{"nothing was converted", false, "other.mp3", true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			buffer := filepath.Join(t.TempDir(), "buffer.mp3")
			if tt.buffered {
				if err := os.WriteFile(buffer, []byte("sound"), 0644); err != nil {
					t.Fatal(err)
				}
			}

			target := filepath.Join(drive, tt.target)
			err := deliverConvertedFile(fsh, buffer, target)
			if (err != nil) != tt.wantErr {
				t.Fatalf("deliverConvertedFile() = %v, want error %v", err, tt.wantErr)
			}
			if !tt.wantErr {
				if content, _ := os.ReadFile(target); string(content) != "sound" {
					t.Errorf("the drive has %q", content)
				}
			}
			//Whatever happened, the temp folder is left clean
			if _, err := os.Stat(buffer); !os.IsNotExist(err) {
				t.Errorf("the converted file is still in the temp folder (%v)", err)
			}
		})
	}
}
