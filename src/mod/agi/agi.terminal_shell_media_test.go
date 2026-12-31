package agi

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// ffmpeg (web/Terminal/backend/shell/media.js) against a stand-in for the
// ffmpeg library, which writes the call it got into the output file.
func TestTerminalShellFFmpeg(t *testing.T) {
	const fakeFFmpeg = `
		var ffmpeg = {};
		["convert", "audioConvert", "imageConvert", "videoConvert", "convertWithProgress"].forEach(function (name) {
			ffmpeg[name] = function (input, output) {
				if (/broken/.test(input)) throw new Error("exit status 1");
				var rest = Array.prototype.slice.call(arguments, 2);
				filelib.writeFile(output, name + " " + input.replace("test:/", "") + " " + JSON.stringify(rest) + "\n");
				return true;
			};
		});`
	const stripped = "this is a stripped down version of ffmpeg, ignoring: "
	files := map[string]string{"in.mp4": "v", "in.wav": "a", "in.png": "p", "in.jpeg": "p", "in.gif": "g", "broken.mp4": "x", "old.mp3": "old\n", "d.mp3/": ""}

	// conv is a command line, the call it makes and the options it warns
	// about ("" for no warning at all)
	convs := []struct{ name, args, output, call, ignored string }{
		{"sound", `-i in.wav out.mp3`, "out.mp3", `audioConvert in.wav [0]`, ""},
		{"sound out of a video", `-i in.mp4 -vn out.m4a`, "out.m4a", `audioConvert in.mp4 [0]`, ""},
		{"sample rate", `-i in.wav -ar 44100 out.mp3`, "out.mp3", `audioConvert in.wav [44100]`, ""},
		{"bitrate", `-i in.wav -b:a 192k out.mp3`, "out.mp3", `convert in.wav [192]`, ""},
		{"bitrate in bits", `-i in.wav -ab 128000 out.mp3`, "out.mp3", `convert in.wav [128]`, ""},
		{"bitrate and sample rate", `-i in.wav -ar 8000 -b:a 64k out.mp3`, "out.mp3", `convert in.wav [64]`, "-ar 8000"},
		{"bitrate of another format", `-i in.wav -b:a 64k out.opus`, "out.opus", `audioConvert in.wav [0]`, "-b:a 64k"},
		{"video", `-i in.mp4 out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, ""},
		{"crf", `-i in.mp4 -crf 28 out.mkv`, "out.mkv", `videoConvert in.mp4 ["",54]`, ""},
		{"best and worst crf", `-i in.mp4 -crf 0 a.mkv -crf 60 out.mkv`, "a.mkv out.mkv", "videoConvert in.mp4 [\"\",1]\nvideoConvert in.mp4 [\"\",100]", ""},
		{"height", `-i in.mp4 -vf scale=-2:720 -crf 23 out.mkv`, "out.mkv", `videoConvert in.mp4 ["720p",44]`, ""},
		{"named scale", `-i in.mp4 -filter:v scale=h=480:w=-1 out.mkv`, "out.mkv", `videoConvert in.mp4 ["480p",0]`, ""},
		{"other height", `-i in.mp4 -vf scale=-2:600 out.mkv`, "out.mkv", `convert in.mp4 [600]`, ""},
		{"other height with crf", `-i in.mp4 -crf 30 -vf scale=-2:600 out.mkv`, "out.mkv", `convert in.mp4 [600]`, "-crf 30"},
		{"size name", `-i in.mp4 -s hd1080 out.mkv`, "out.mkv", `videoConvert in.mp4 ["1080p",0]`, "only the height"},
		{"width of a video", `-i in.mp4 -vf scale=640:-2 out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-vf scale=640:-2"},
		{"picture", `-i in.png out.jpg`, "out.jpg", `imageConvert in.png [1,0]`, ""},
		{"picture width", `-i in.png -vf scale=800:-1 out.jpg`, "out.jpg", `convert in.png [800]`, ""},
		{"half a picture", `-i in.png -vf scale=iw/2:ih/2 -q:v 31 out.jpg`, "out.jpg", `imageConvert in.png [0.5,100]`, ""},
		{"scaled one way", `-i in.png -vf 'scale=iw*.25:-1' out.png`, "out.png", `imageConvert in.png [0.25,0]`, ""},
		{"stretched picture", `-i in.png -vf scale=iw/2:ih/4 out.png`, "out.png", `imageConvert in.png [1,0]`, "-vf scale=iw/2:ih/4"},
		{"webp quality", `-i in.png -q:v 80 out.webp`, "out.webp", `imageConvert in.png [1,20]`, ""},
		{"width the library cannot set", `-i in.jpeg -vf scale=800:-1 out.png`, "out.png", `imageConvert in.jpeg [1,0]`, "-vf scale=800:-1"},
		{"video to gif", `-i in.mp4 -vf fps=10,scale=320:-1:flags=lanczos out.gif`, "out.gif", `convert in.mp4 [320]`, "-vf fps=10, flags=lanczos"},
		{"gif of a height", `-i in.mp4 -vf scale=-1:240 out.gif`, "out.gif", `videoConvert in.mp4 ["240p",0]`, ""},
		{"gif to video", `-i in.gif out.mp4`, "out.mp4", `videoConvert in.gif ["",0]`, ""},
		{"other format", `-i in.mp4 out.nut`, "out.nut", `convertWithProgress in.mp4 []`, ""},

		// options it has no use for never stop the conversion
		{"many extra options", `-hide_banner -loglevel info -ss 00:00:05 -i in.mp4 -c:v libx264 -preset slow -movflags +faststart -map 0:v:0 -map -0:s -an -shortest -crf 23 out.mp4`,
			"out.mp4", `videoConvert in.mp4 ["",44]`,
			"-ss 00:00:05, -c:v libx264, -preset slow, -movflags +faststart, -map 0:v:0, -map -0:s, -an, -shortest"},
		{"copy", `-i in.mp4 -c copy out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-c copy"},
		{"unknown flags", `-i in.mp4 -nosuch -other -last out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-nosuch, -other, -last"},
		{"options after the output", `-i in.mp4 out.mkv -threads 4`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-threads 4"},
		{"second input", `-i in.mp4 -i in.wav out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-i in.wav"},
		{"value that makes no sense", `-i in.mp4 -crf good out.mkv`, "out.mkv", `videoConvert in.mp4 ["",0]`, "-crf good"},

		{"options of each output", `-i in.wav -b:a 64k a.mp3 b.ogg`, "a.mp3 b.ogg", "convert in.wav [64]\naudioConvert in.wav [0]", ""},
		{"overwrite", `-y -i in.wav old.mp3`, "old.mp3", `audioConvert in.wav [0]`, ""},
	}
	for _, tc := range convs {
		t.Run(tc.name, func(t *testing.T) {
			vm, dir := newTerminalShellVM(t)
			writeTree(t, dir, files)
			if _, err := vm.Run(fakeFFmpeg); err != nil {
				t.Fatal(err)
			}
			r := runShell(t, vm, "ffmpeg "+tc.args, "cat "+tc.output)
			if r.Out != tc.call+"\n" {
				t.Errorf("call = %q, want %q (stderr %q)", r.Out, tc.call+"\n", r.Err)
			}
			switch {
			case tc.ignored == "" && strings.Contains(r.Err, "warning"):
				t.Errorf("unexpected warning %q", r.Err)
			case strings.HasPrefix(tc.ignored, "-"):
				if !strings.Contains(r.Err, stripped+tc.ignored+"\n") {
					t.Errorf("stderr = %q, want it to ignore %q", r.Err, tc.ignored)
				}
			case !strings.Contains(r.Err, tc.ignored):
				t.Errorf("stderr = %q, want it to contain %q", r.Err, tc.ignored)
			}
		})
	}

	asks := func(answer string) string {
		return fakeFFmpeg + `var __tty = true; __sh.hooks.terminal = function () { return {cols: 80, rows: 24, input: true}; };
			__sh.hooks.readLine = function (o) { return ` + answer + `; };`
	}
	cases := []shellCase{
		{name: "messages", files: files, lines: []string{`ffmpeg -i in.wav out.mp3`}, err: "Converting 'in.wav' to 'out.mp3'...\n'out.mp3' saved ["},
		{name: "quiet", files: files, lines: []string{`ffmpeg -v error -i in.wav out.mp3; ls out.mp3`}, out: "out.mp3\n"},
		{name: "warned but fine", files: files, lines: []string{`ffmpeg -i in.wav -threads 2 out.mp3 2>/dev/null; echo $?`}, out: "0\n"},
		{name: "shown before the conversion", files: files, setup: fakeFFmpeg + `__sh.hooks.flush = function () { filelib.writeFile("test:/flushed", String(filelib.fileExists("test:/out.mp3"))); };`,
			lines: []string{`ffmpeg -v error -i in.wav out.mp3; cat flushed`}, out: "false"},
		{name: "keeps an existing file", files: files, lines: []string{`ffmpeg -i in.wav old.mp3`}, err: "already exists. Use -y", status: 1},
		{name: "never overwrites", files: files, setup: asks(`"y"`), lines: []string{`ffmpeg -n -i in.wav old.mp3`}, err: "already exists", status: 1},
		{name: "asks, yes", files: files, setup: asks(`"y"`), lines: []string{`ffmpeg -v error -i in.wav old.mp3; cat old.mp3`}, out: "audioConvert in.wav [0]\n"},
		{name: "asks, no", files: files, setup: asks(`""`), lines: []string{`ffmpeg -i in.wav old.mp3`}, err: "not overwriting", status: 1},
		{name: "asks, Ctrl+D", files: files, setup: asks(`null`), lines: []string{`ffmpeg -i in.wav old.mp3; cat old.mp3`}, out: "old\n", err: "not overwriting"},
		{name: "failed conversion", files: files, lines: []string{`ffmpeg -i broken.mp4 out.mkv`}, err: "out.mkv: exit status 1", status: 1},
		{name: "onto itself", files: files, lines: []string{`ffmpeg -y -i in.wav ./in.wav`}, err: "same as the input", status: 1},
		{name: "missing input", files: files, lines: []string{`ffmpeg -i nope.wav out.mp3`}, err: "nope.wav: No such file", status: 1},
		{name: "folder as output", files: files, lines: []string{`ffmpeg -i in.wav d.mp3`}, err: "d.mp3: Is a directory", status: 1},
		{name: "missing folder", files: files, lines: []string{`ffmpeg -i in.wav nope/out.mp3`}, err: "No such file", status: 1},
		{name: "no extension", files: files, lines: []string{`ffmpeg -i in.wav out`}, err: "file extension", status: 1},
		{name: "no input", files: files, lines: []string{`ffmpeg out.mp3`}, err: "at least one input", status: 1},
		{name: "no output", files: files, lines: []string{`ffmpeg -i in.wav`}, err: "at least one output", status: 1},
		{name: "pipe", files: files, lines: []string{`ffmpeg -i in.wav -f mp3 -`}, err: "pipe is not supported", status: 1},
		{name: "no arguments", lines: []string{`ffmpeg`}, err: "usage: ffmpeg", status: 1},
		{name: "help", lines: []string{`ffmpeg -h | head -1`}, out: "usage: ffmpeg [-y|-n] -i INPUT [OPTION]... OUTPUT\n"},
	}
	for i := range cases {
		if cases[i].setup == "" {
			cases[i].setup = fakeFFmpeg
		}
	}
	runShellCases(t, cases)

	runShellCases(t, []shellCase{
		{name: "not on this server", files: files, lines: []string{`ffmpeg -i in.wav out.mp3`}, err: "ffmpeg is not installed on this server", status: 1},
	})
}

// The same command on the real library and a real ffmpeg, where there is one
func TestTerminalShellFFmpegForReal(t *testing.T) {
	for _, bin := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip(bin + " is not installed")
		}
	}
	libs := terminalShellLibs
	defer func() { terminalShellLibs = libs }()
	terminalShellLibs = append(append(libs[:0:0], libs...), (*Gateway).injectFFmpegFunctions)
	vm, dir := newTerminalShellVM(t)
	t.Chdir(t.TempDir()) //a drive without a buffer folder uses the current one

	video := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=1",
		"-f", "lavfi", "-i", "sine=duration=1", "-shortest", filepath.Join(dir, "in.mkv"))
	if out, err := video.CombinedOutput(); err != nil {
		t.Skipf("this ffmpeg cannot make the test video: %v %s", err, out)
	}

	probe := func(file, entries string) string {
		out, err := exec.Command("ffprobe", "-v", "error", "-show_entries", entries, "-of", "csv=p=0", filepath.Join(dir, file)).Output()
		if err != nil {
			t.Errorf("%s cannot be read: %v", file, err)
		}
		return strings.Join(strings.Fields(string(out)), " ")
	}
	for _, tc := range []struct{ args, output, entries, want string }{
		{`-i in.mkv -c:v libx265 -preset slow -vf scale=-2:144 -crf 40 out.mkv`, "out.mkv", "stream=height", "144"},
		{`-i in.mkv -vf scale=-2:120 small.mkv`, "small.mkv", "stream=height", "120"},
		{`-i in.mkv -vn -ar 22050 out.wav`, "out.wav", "stream=sample_rate", "22050"},
		{`-i in.mkv -b:a 64k out.flac`, "out.flac", "stream=codec_name", "flac"},
		{`-i in.mkv -vf fps=5,scale=160:-1 out.gif`, "out.gif", "stream=width,height", "160,120"},
		{`-i out.gif -vf scale=iw/2:-1 half.gif`, "half.gif", "stream=width,height", "80,60"},
	} {
		r := runShell(t, vm, "ffmpeg "+tc.args)
		if r.Status != 0 {
			t.Errorf("ffmpeg %s: status %d, %s", tc.args, r.Status, r.Err)
			continue
		}
		if got := probe(tc.output, tc.entries); got != tc.want {
			t.Errorf("ffmpeg %s: %s = %q, want %q", tc.args, tc.entries, got, tc.want)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "bad.mp4"), []byte("not a video"), 0644); err != nil {
		t.Fatal(err)
	}
	if r := runShell(t, vm, "ffmpeg -i bad.mp4 bad.mkv", "ls bad.mkv"); !strings.Contains(r.Err, "conversion failed") || r.Out != "" {
		t.Errorf("a file that is no video: out %q, stderr %q", r.Out, r.Err)
	}
}
