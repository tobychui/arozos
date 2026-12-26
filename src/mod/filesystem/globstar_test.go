package filesystem

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"imuslab.com/arozos/mod/filesystem/abstractions/localfs"
)

func TestSplitGlobstar(t *testing.T) {
	cases := []struct {
		pattern string
		base    string
		rest    string
		ok      bool
	}{
		{"user:/Music/**/*.mp3", "user:/Music", "**/*.mp3", true},
		{"user:/**", "user:/", "**", true},
		{"user:/**/*.mp3", "user:/", "**/*.mp3", true},
		{"user:/Photo/20*/**/a/*.jpg", "user:/Photo/20*", "**/a/*.jpg", true},
		{"user:/a/**/b/**/c", "user:/a", "**/b/**/c", true},
		{"user:\\Music\\**\\*.mp3", "user:/Music", "**/*.mp3", true},
		{"user:/Music/*.mp3", "", "", false},
		{"user:/Music/a**b/*.mp3", "", "", false},  //only a whole element counts
		{"user:/Music/**/../*.mp3", "", "", false}, //the .. takes the ** away
	}
	for _, c := range cases {
		base, rest, ok := SplitGlobstar(c.pattern)
		if base != c.base || strings.Join(rest, "/") != c.rest || ok != c.ok {
			t.Errorf("SplitGlobstar(%q) = %q, %q, %v, want %q, %q, %v", c.pattern, base, rest, ok, c.base, c.rest, c.ok)
		}
	}
}

func TestGlobBelow(t *testing.T) {
	root := filepath.ToSlash(t.TempDir())
	for _, file := range []string{
		"one.mp3", "one.txt", "Album/two.mp3", "Album/cover.jpg", "Album/Disc 1/three.mp3",
		"Album/Disc 1/Live/four.mp3", "Other [Hi-Res]/five.mp3", ".metadata/six.mp3", "Album/.trash/seven.mp3",
	} {
		p := filepath.Join(root, filepath.FromSlash(file))
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	fsa := localfs.NewLocalFileSystemAbstraction("t", root+"/", "public", false)

	cases := []struct {
		pattern string
		want    []string
	}{
		//Also in the folder itself, and none of the hidden ones
		{"**/*.mp3", []string{"Album/Disc 1/Live/four.mp3", "Album/Disc 1/three.mp3", "Album/two.mp3", "Other [Hi-Res]/five.mp3", "one.mp3"}},
		{"**/two.*", []string{"Album/two.mp3"}},
		{"**/Disc ?/*.mp3", []string{"Album/Disc 1/three.mp3"}},
		{"**/Disc 1/**/*.mp3", []string{"Album/Disc 1/Live/four.mp3", "Album/Disc 1/three.mp3"}},
		{"**/**/two.mp3", []string{"Album/two.mp3"}}, //once, whichever ** found it
		{"**/Other [Hi-Res]/*", []string{"Other [Hi-Res]/five.mp3"}},
		{"**/*.flac", []string{}},
		{"**", []string{"Album", "Album/Disc 1", "Album/Disc 1/Live", "Album/Disc 1/Live/four.mp3", "Album/Disc 1/three.mp3",
			"Album/cover.jpg", "Album/two.mp3", "Other [Hi-Res]", "Other [Hi-Res]/five.mp3", "one.mp3", "one.txt"}},
		//Many ** must not take long
		{strings.Repeat("**/a/", 40) + "x", []string{}},
	}
	for _, c := range cases {
		found, err := GlobBelow(context.Background(), fsa, root, strings.Split(c.pattern, "/"))
		if err != nil {
			t.Errorf("%s: %v", c.pattern, err)
			continue
		}
		for i := range found {
			found[i] = strings.TrimPrefix(found[i], root+"/")
		}
		if strings.Join(found, "|") != strings.Join(c.want, "|") {
			t.Errorf("%s found %q, want %q", c.pattern, found, c.want)
		}
	}

	if _, err := GlobBelow(context.Background(), fsa, root, []string{"**", "[a"}); err == nil {
		t.Error("a malformed pattern must be an error")
	}
	if _, err := GlobBelow(context.Background(), fsa, root+"/not there", []string{"**"}); err == nil {
		t.Error("a folder that cannot be read must be an error")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := GlobBelow(ctx, fsa, root, []string{"**"}); !errors.Is(err, context.Canceled) {
		t.Errorf("a stopped search returned %v", err)
	}
}
