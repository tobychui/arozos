package transcoder

import (
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// TestNV12ScaleFilter verifies the shared scale/format filter chain used by
// the hardware encoders that accept plain system-memory frames.
func TestNV12ScaleFilter(t *testing.T) {
	cases := []struct {
		name  string
		scale string
		want  string
	}{
		{"no resize", "", "format=nv12"},
		{"resize", "scale=w=640:h=360", "scale=w=640:h=360,format=nv12"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := nv12ScaleFilter(tc.scale)
			if got != tc.want {
				t.Errorf("nv12ScaleFilter(%q) = %q, want %q", tc.scale, got, tc.want)
			}
		})
	}
}

// TestCandidateHWProfiles verifies that every profile the current platform
// offers is well-formed: it has a name, a codec, and a scale filter that
// does not panic and always returns a non-empty filter chain.
func TestCandidateHWProfiles(t *testing.T) {
	for _, profile := range candidateHWProfiles() {
		if profile.Name == "" {
			t.Errorf("profile has empty Name: %+v", profile)
		}
		if profile.Codec == "" {
			t.Errorf("profile %q has empty Codec", profile.Name)
		}
		if profile.ScaleFilter == nil {
			t.Fatalf("profile %q has nil ScaleFilter", profile.Name)
		}
		for _, resolution := range []TranscodeOutputResolution{TranscodeResolution_original, TranscodeResolution_360p, TranscodeResolution_1080p} {
			scale, _ := resolutionScaleFilter(resolution)
			if vf := profile.ScaleFilter(scale); vf == "" {
				t.Errorf("profile %q ScaleFilter(%q) returned empty string", profile.Name, scale)
			}
		}
		if profile.ProbeSize != "" && !regexp.MustCompile(`^\d+x\d+$`).MatchString(profile.ProbeSize) {
			t.Errorf("profile %q has malformed ProbeSize %q, want WxH", profile.Name, profile.ProbeSize)
		}
	}
}

// TestProbeArgs verifies the probe command line: profile args are placed in the
// order ffmpeg expects, and ProbeSize overrides the default test frame size
// (VideoToolbox needs a larger frame than the 320x240 default to open at all).
func TestProbeArgs(t *testing.T) {
	cases := []struct {
		name        string
		profile     *hwEncoderProfile
		wantSize    string
		wantOrdered []string // args that must appear in this relative order
		wantAbsent  []string
	}{
		{
			name: "default probe size and no pre-input",
			profile: &hwEncoderProfile{
				Name:        "system memory encoder",
				Codec:       "h264_fake",
				ScaleFilter: nv12ScaleFilter,
				EncodeArgs:  []string{"-preset", "fast"},
			},
			wantSize:    defaultProbeSize,
			wantOrdered: []string{"-i", "-vf", "scale=w=640:h=480,format=nv12", "-vcodec", "h264_fake", "-preset", "fast", "-f", "null", "-"},
		},
		{
			name: "explicit probe size overrides the default",
			profile: &hwEncoderProfile{
				Name:        "videotoolbox-like",
				Codec:       "h264_videotoolbox",
				ScaleFilter: nv12ScaleFilter,
				EncodeArgs:  []string{"-realtime", "1"},
				ProbeSize:   "640x480",
			},
			wantSize:    "640x480",
			wantOrdered: []string{"-i", "-vf", "scale=w=1280:h=960,format=nv12", "-vcodec", "h264_videotoolbox", "-realtime", "1"},
			wantAbsent:  []string{"color=c=black:s=" + defaultProbeSize + ":d=0.1"},
		},
		{
			name: "pre-input args come before the input",
			profile: &hwEncoderProfile{
				Name:        "vaapi-like",
				Codec:       "h264_vaapi",
				PreInput:    []string{"-vaapi_device", "/dev/dri/renderD128"},
				ScaleFilter: func(string) string { return "format=nv12,hwupload" },
			},
			wantSize:    defaultProbeSize,
			wantOrdered: []string{"-vaapi_device", "/dev/dri/renderD128", "-f", "lavfi", "-i"},
		},
		{
			name: "empty scale filter emits no -vf",
			profile: &hwEncoderProfile{
				Name:        "no filter",
				Codec:       "h264_fake",
				ScaleFilter: func(string) string { return "" },
			},
			wantSize:   defaultProbeSize,
			wantAbsent: []string{"-vf"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := probeArgs(tc.profile)
			joined := strings.Join(args, " ")

			wantInput := "color=c=black:s=" + tc.wantSize + ":d=0.1"
			if !strings.Contains(joined, wantInput) {
				t.Errorf("probeArgs() = %v, want it to contain input %q", args, wantInput)
			}

			at := 0
			for _, want := range tc.wantOrdered {
				found := -1
				for i := at; i < len(args); i++ {
					if args[i] == want {
						found = i
						break
					}
				}
				if found == -1 {
					t.Fatalf("probeArgs() = %v, missing %q at or after index %d", args, want, at)
				}
				at = found + 1
			}

			for _, absent := range tc.wantAbsent {
				for _, arg := range args {
					if arg == absent {
						t.Errorf("probeArgs() = %v, did not expect %q", args, absent)
					}
				}
			}
		})
	}
}

// TestGetHWEncoderProfile_Cached verifies that repeated calls return the same
// cached result (the underlying probe only runs once per process).
func TestGetHWEncoderProfile_Cached(t *testing.T) {
	first := getHWEncoderProfile()
	second := getHWEncoderProfile()
	if first != second {
		t.Errorf("getHWEncoderProfile() returned different results across calls: %v vs %v", first, second)
	}
}

// TestProfilesForceIDR guards the HLS segment length: without their forced IDR
// option NVENC and QSV turn -force_key_frames into plain I-frames, which the
// HLS muxer cannot cut on, and segments grow to the default GOP (~10s).
// Platforms with neither candidate pass trivially.
func TestProfilesForceIDR(t *testing.T) {
	// The two encoders spell the option differently
	options := map[string]string{
		"h264_nvenc": "-forced-idr",
		"h264_qsv":   "-forced_idr",
	}
	for _, profile := range candidateHWProfiles() {
		option, ok := options[profile.Codec]
		if !ok {
			continue
		}
		i := indexOf(profile.EncodeArgs, option)
		if i == -1 || i+1 >= len(profile.EncodeArgs) || profile.EncodeArgs[i+1] != "1" {
			t.Errorf("%s EncodeArgs = %v, want %s 1", profile.Name, profile.EncodeArgs, option)
		}
	}
}

// TestQSVSegmentLength runs a real HLS transcode through Quick Sync and checks
// that the segments are cut on time, for every Quick Sync pipeline. Skipped on hosts without a working QSV.
func TestQSVSegmentLength(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed on this host")
	}
	tested := false
	for _, profile := range getHWEncoderProfiles() {
		if profile.Codec == "h264_qsv" {
			tested = true
			t.Run(profile.Name, func(t *testing.T) { checkSegmentLength(t, profile) })
		}
	}
	if !tested {
		t.Skip("no usable Quick Sync encoder on this host")
	}
}

// checkSegmentLength transcodes a test clip to HLS with the given profile and
// fails when a segment is noticeably longer than hlsSegmentSeconds.
func checkSegmentLength(t *testing.T, profile *hwEncoderProfile) {
	t.Helper()
	dir := t.TempDir()
	source := filepath.Join(dir, "source.mp4")
	generateTestVideo(t, source)
	args, err := buildHLSArgs(source, dir, TranscodeResolution_original, 0, "/seg/", profile)
	if err != nil {
		t.Fatalf("buildHLSArgs: %v", err)
	}
	if output, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
		t.Fatalf("transcode failed: %v (%s)", err, output)
	}
	playlist, err := os.ReadFile(filepath.Join(dir, hlsPlaylistName))
	if err != nil {
		t.Fatalf("reading the playlist: %v", err)
	}

	segments := 0
	for _, line := range strings.Split(string(playlist), "\n") {
		value, ok := strings.CutPrefix(strings.TrimSpace(line), "#EXTINF:")
		if !ok {
			continue
		}
		segments++
		length, err := strconv.ParseFloat(strings.TrimSuffix(value, ","), 64)
		if err != nil {
			t.Fatalf("unreadable segment length %q: %v", line, err)
		}
		if length > hlsSegmentSeconds+0.5 {
			t.Errorf("segment %d is %.2fs long, want about %ds", segments, length, hlsSegmentSeconds)
		}
	}
	if segments == 0 {
		t.Error("the playlist lists no segments")
	}
}
