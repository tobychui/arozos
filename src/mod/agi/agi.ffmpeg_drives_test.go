package agi

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"golang.org/x/net/webdav"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/filesystem/abstractions/webdavfs"
	"imuslab.com/arozos/mod/user"
)

// newFFmpegDrivesUser returns a user with two drives: "test:/", a local folder,
// and "dav:/", a WebDAV server which keeps its files in the second folder
// returned. Both hold in.wav and in.png.
func newFFmpegDrivesUser(t *testing.T) (u *user.User, local string, remote string) {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is not installed")
	}
	u, local = newFsTestUser(t)
	remote = t.TempDir()

	srv := httptest.NewServer(&webdav.Handler{FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()})
	t.Cleanup(srv.Close)
	mount, err := webdavfs.NewWebDAVMount("dav", "public", srv.URL, "", "")
	if err != nil {
		t.Fatalf("mounting the WebDAV drive: %v", err)
	}
	pool := u.HomeDirectories
	pool.Storages = append(pool.Storages, &filesystem.FileSystemHandler{
		Name: "dav", UUID: "dav", Path: srv.URL, Hierarchy: "public", Filesystem: "webdav",
		RequireBuffer: true, FileSystemAbstraction: mount,
	})
	for _, fsh := range pool.Storages {
		fsh.RuntimePersistenceConfig.LocalBufferPath = t.TempDir()
	}

	for _, dir := range []string{local, remote} {
		makeTestSound(t, filepath.Join(dir, "in.wav"))
		if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:size=16x16",
			"-frames:v", "1", filepath.Join(dir, "in.png")).CombinedOutput(); err != nil {
			t.Fatalf("making the test picture: %v %s", err, out)
		}
	}

	return u, local, remote
}

// newFFmpegVM returns a VM with the ffmpeg library, as each script gets its own
func newFFmpegVM(u *user.User) *otto.Otto {
	vm := otto.New()
	minimalGateway().injectFFmpegFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm
}

func newFFmpegDrivesVM(t *testing.T) (vm *otto.Otto, local string, remote string) {
	t.Helper()
	u, local, remote := newFFmpegDrivesUser(t)
	return newFFmpegVM(u), local, remote
}

// ffmpegProgressCalls are the conversions that take a progress file, which
// follows rest
var ffmpegProgressCalls = []struct{ function, input, output, rest string }{
	{"audioConvert", "in.wav", "audio.mp3", ", 0"},
	{"imageConvert", "in.png", "image.jpg", ", 0, 0"},
	{"videoConvert", "in.png", "video.gif", `, "", 0`},
	{"convertWithProgress", "in.wav", "progress.mp3", ""},
}

func readFFmpegProgress(t *testing.T, path string) (progress struct {
	OutputSize int64   `json:"output_size"`
	Percentage float64 `json:"percentage"`
	Completed  bool    `json:"completed"`
}) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("no progress file: %v", err)
	}
	if err := json.Unmarshal(data, &progress); err != nil {
		t.Fatalf("progress file %q: %v", data, err)
	}
	return progress
}

func makeTestSound(t *testing.T, path string) {
	t.Helper()
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2", path).CombinedOutput(); err != nil {
		t.Fatalf("making the test sound: %v %s", err, out)
	}
}

// Every conversion reads its input from the input's drive and writes its
// output to the output's drive. The two cases on one drive show that both
// drives work; the others need the library to tell them apart.
func TestFFmpegBetweenDrives(t *testing.T) {
	vm, local, remote := newFFmpegDrivesVM(t)
	folder := map[string]string{"test": local, "dav": remote}

	calls := []struct{ function, input, output, rest string }{
		{"convert", "in.wav", "convert.mp3", ", 0"},
		{"audioConvert", "in.wav", "audio.mp3", ", 0"},
		{"imageConvert", "in.png", "image.jpg", ", 0, 0"},
		{"videoConvert", "in.png", "video.gif", `, "", 0`},
		{"convertWithProgress", "in.wav", "progress.mp3", ""},
	}
	for _, way := range [][2]string{{"test", "test"}, {"dav", "dav"}, {"test", "dav"}, {"dav", "test"}} {
		for _, c := range calls {
			t.Run(way[0]+" to "+way[1]+"/"+c.function, func(t *testing.T) {
				output := way[0] + "_" + c.output
				script := "ffmpeg." + c.function + `("` + way[0] + ":/" + c.input + `", "` + way[1] + ":/" + output + `"` + c.rest + ")"
				if _, err := vm.Run(script); err != nil {
					t.Fatalf("%s: %v", script, err)
				}
				if info, err := os.Stat(filepath.Join(folder[way[1]], output)); err != nil || info.Size() == 0 {
					t.Errorf("%s wrote nothing: %v", script, err)
				}
			})
		}
	}
}

// A path on a network drive must never be opened as a path of the host. The
// file here is in no drive of the user, and the network drive has none of
// that name, so there is nothing to convert.
func TestFFmpegStaysOffTheHost(t *testing.T) {
	vm, local, _ := newFFmpegDrivesVM(t)
	outside := t.TempDir()
	t.Chdir(outside) //on Windows a path without a drive letter is on the current one
	makeTestSound(t, filepath.Join(outside, "secret.wav"))
	hostPath := filepath.ToSlash(outside[len(filepath.VolumeName(outside)):]) + "/secret.wav"

	_, err := vm.Run(`ffmpeg.audioConvert("dav:` + hostPath + `", "test:/stolen.mp3", 0)`)
	if err == nil {
		t.Errorf("converted dav:%s, which is not on that drive", hostPath)
	}
	if _, err := os.Stat(filepath.Join(local, "stolen.mp3")); err == nil {
		t.Errorf("the user got the host file %s as test:/stolen.mp3", filepath.Join(outside, "secret.wav"))
	}
}

// The progress file is a path on one of the user's drives too. On a network
// drive it must not be written to the same path of the host, where the file
// here is in no drive of the user.
func TestFFmpegProgressStaysOffTheHost(t *testing.T) {
	vm, _, _ := newFFmpegDrivesVM(t)
	outside := t.TempDir()
	t.Chdir(outside) //on Windows a path without a drive letter is on the current one
	hostFolder := filepath.ToSlash(outside[len(filepath.VolumeName(outside)):])

	for _, c := range ffmpegProgressCalls {
		t.Run(c.function, func(t *testing.T) {
			const content = "a file of the server"
			victim := filepath.Join(outside, c.function+".txt")
			if err := os.WriteFile(victim, []byte(content), 0644); err != nil {
				t.Fatal(err)
			}
			script := "ffmpeg." + c.function + `("test:/` + c.input + `", "test:/` + c.output + `"` + c.rest +
				`, "dav:` + hostFolder + "/" + c.function + `.txt")`
			_, scriptErr := vm.Run(script)
			got, err := os.ReadFile(victim)
			if err != nil {
				t.Fatalf("%s removed the host file: %v", script, err)
			}
			if string(got) != content {
				t.Errorf("%s (error: %v) overwrote the host file %s with %s", script, scriptErr, victim, got)
			}
		})
	}
}

// The progress file is written on the drive it was asked for, and nothing else
// is left behind.
func TestFFmpegProgressOnBothDrives(t *testing.T) {
	u, local, remote := newFFmpegDrivesUser(t)
	vm := newFFmpegVM(u)
	for drive, folder := range map[string]string{"test": local, "dav": remote} {
		for _, c := range ffmpegProgressCalls {
			t.Run(drive+"/"+c.function, func(t *testing.T) {
				name := c.function + ".json"
				script := "ffmpeg." + c.function + `("test:/` + c.input + `", "test:/` + c.output + `"` + c.rest + `, "` + drive + ":/" + name + `")`
				if _, err := vm.Run(script); err != nil {
					t.Fatalf("%s: %v", script, err)
				}
				if p := readFFmpegProgress(t, filepath.Join(folder, name)); !p.Completed || p.Percentage != 100 || p.OutputSize == 0 {
					t.Errorf("%s ended with progress %+v", script, p)
				}
			})
		}
	}
	folders := []string{local, remote}
	for _, fsh := range u.HomeDirectories.Storages {
		folders = append(folders, fsh.RuntimePersistenceConfig.LocalBufferPath)
	}
	for _, folder := range folders {
		if left, _ := filepath.Glob(filepath.Join(folder, "*.ffprog")); len(left) > 0 {
			t.Errorf("left behind: %v", left)
		}
	}
	for _, fsh := range u.HomeDirectories.Storages {
		if left, _ := os.ReadDir(fsh.RuntimePersistenceConfig.LocalBufferPath); len(left) > 0 {
			t.Errorf("%d files left in the buffer folder of %s", len(left), fsh.UUID)
		}
	}
}

// Without write access to the progress file nothing is converted
func TestFFmpegProgressNeedsWriteAccess(t *testing.T) {
	u, local, remote := newFFmpegDrivesUser(t)
	for _, fsh := range u.HomeDirectories.Storages {
		fsh.ReadOnly = fsh.UUID == "dav"
	}
	vm := newFFmpegVM(u)
	for _, c := range ffmpegProgressCalls {
		for _, path := range []string{"dav:/progress.json", "nodrive:/progress.json", "test:/../progress.json"} {
			script := "ffmpeg." + c.function + `("test:/` + c.input + `", "test:/` + c.output + `"` + c.rest + `, "` + path + `")`
			if _, err := vm.Run(script); err == nil || !strings.HasPrefix(err.Error(), errNamePermission) {
				t.Errorf("%s: error %v, want %s", script, err, errNamePermission)
			}
		}
		if _, err := os.Stat(filepath.Join(local, c.output)); err == nil {
			t.Errorf("%s converted without its progress file", c.function)
		}
	}
	if _, err := os.Stat(filepath.Join(remote, "progress.json")); err == nil {
		t.Error("a progress file was written to a read only drive")
	}
	if _, err := vm.Run(`ffmpeg.cancel("dav:/progress.json")`); err == nil || !strings.HasPrefix(err.Error(), errNamePermission) {
		t.Errorf("cancel on a read only drive: %v", err)
	}
	//Leaving it out still means no progress file
	for _, none := range []string{"", `, ""`, ", undefined", ", null"} {
		if _, err := vm.Run(`ffmpeg.audioConvert("test:/in.wav", "test:/none.mp3", 0` + none + ")"); err != nil {
			t.Errorf("progress file %q: %v", none, err)
		}
	}
}

// Another script stops a conversion by its progress file, on either drive. A
// file of the same path on the other drive is another conversion.
func TestFFmpegCancelByProgressFile(t *testing.T) {
	u, local, remote := newFFmpegDrivesUser(t)
	//Long enough to be caught running: ten hours of silence
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono",
		"-t", "36000", "-c:a", "adpcm_ima_wav", filepath.Join(local, "long.wav")).CombinedOutput(); err != nil {
		t.Skipf("this ffmpeg cannot make the long test sound: %v %s", err, out)
	}
	for _, way := range []struct{ drive, other, folder string }{{"test", "dav", local}, {"dav", "test", remote}} {
		t.Run(way.drive, func(t *testing.T) {
			converted := make(chan error, 1)
			go func() {
				_, err := newFFmpegVM(u).Run(`ffmpeg.audioConvert("test:/long.wav", "test:/long.flac", 48000, "` + way.drive + `:/job.json")`)
				converted <- err
			}()
			vm := newFFmpegVM(u)
			cancel := func(drive string) bool {
				v, err := vm.Run(`ffmpeg.cancel("` + drive + `:/job.json")`)
				if err != nil {
					t.Errorf("cancel: %v", err)
				}
				stopped, _ := v.ToBoolean()
				return stopped
			}
			deadline := time.Now().Add(20 * time.Second)
			for {
				if cancel(way.other) {
					t.Fatalf("cancelled the conversion of %s:/job.json through %s:/job.json", way.drive, way.other)
				}
				if cancel(way.drive) {
					break
				}
				if time.Now().After(deadline) || len(converted) > 0 {
					t.Fatal("the running conversion was never found")
				}
				time.Sleep(10 * time.Millisecond)
			}
			if err := <-converted; err == nil {
				t.Error("the cancelled conversion did not fail")
			}
			if p := readFFmpegProgress(t, filepath.Join(way.folder, "job.json")); p.Completed {
				t.Errorf("the cancelled conversion reports %+v", p)
			}
			if _, err := os.Stat(filepath.Join(local, "long.flac")); err == nil {
				t.Error("the cancelled conversion left an output file")
			}
		})
	}
}
