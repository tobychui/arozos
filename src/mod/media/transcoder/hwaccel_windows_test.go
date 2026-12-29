//go:build windows
// +build windows

package transcoder

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// qsvProfiles returns the Quick Sync candidates, in the order they are tried.
func qsvProfiles() []*hwEncoderProfile {
	var profiles []*hwEncoderProfile
	for _, profile := range candidateHWProfiles() {
		if profile.Codec == "h264_qsv" {
			profiles = append(profiles, profile)
		}
	}
	return profiles
}

// TestQSVProfiles verifies the GPU decode pipeline is tried first and the
// encode-only one stays behind it as a fallback of its own.
func TestQSVProfiles(t *testing.T) {
	profiles := qsvProfiles()
	if len(profiles) != 2 {
		t.Fatalf("got %d Quick Sync profiles, want 2", len(profiles))
	}
	if got, want := strings.Join(profiles[0].DecodeArgs, " "), "-hwaccel d3d11va -hwaccel_device "+qsvDecodeDevice; got != want {
		t.Errorf("first profile DecodeArgs = %q, want %q", got, want)
	}
	if len(profiles[1].DecodeArgs) != 0 || len(profiles[1].PreInput) != 0 {
		t.Errorf("second profile should only encode on the GPU, got %+v", profiles[1])
	}
	usable := selectWorkingProfiles(profiles, func(*hwEncoderProfile) bool { return true })
	if len(usable) != 2 {
		t.Errorf("only %d profiles kept when both work, want both in the fallback chain", len(usable))
	}
}

// TestNV12FirstScaleFilter verifies frames are made 8-bit before scaling.
func TestNV12FirstScaleFilter(t *testing.T) {
	cases := []struct{ name, scale, want string }{
		{"no resize", "", "format=nv12"},
		{"resize", "scale=w=640:h=360", "format=nv12,scale=w=640:h=360"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := nv12FirstScaleFilter(tc.scale); got != tc.want {
				t.Errorf("nv12FirstScaleFilter(%q) = %q, want %q", tc.scale, got, tc.want)
			}
		})
	}
}

// TestQSVTranscodes10BitHEVC runs a 10-bit HEVC clip through every usable Quick
// Sync pipeline and checks the result is the 8-bit H.264 browsers can play.
func TestQSVTranscodes10BitHEVC(t *testing.T) {
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " not installed on this host")
		}
	}
	profiles := selectWorkingProfiles(qsvProfiles(), testHWEncoder)
	if len(profiles) == 0 {
		t.Skip("no usable Quick Sync encoder on this host")
	}

	dir := t.TempDir()
	source := filepath.Join(dir, "source.mp4")
	if output, err := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=2",
		"-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
		source).CombinedOutput(); err != nil {
		t.Skipf("could not generate a 10-bit HEVC clip: %v (%s)", err, output)
	}

	for _, profile := range profiles {
		for _, resolution := range []TranscodeOutputResolution{TranscodeResolution_original, TranscodeResolution_360p} {
			t.Run(profile.Name+" "+string(resolution), func(t *testing.T) {
				args, err := buildMP4Args(source, resolution, 0.5, profile)
				if err != nil {
					t.Fatalf("buildMP4Args: %v", err)
				}
				video, err := exec.Command("ffmpeg", args...).Output()
				if err != nil {
					t.Fatalf("transcode failed: %v", err)
				}
				result := filepath.Join(t.TempDir(), "out.mp4")
				if err := os.WriteFile(result, video, 0644); err != nil {
					t.Fatal(err)
				}
				info, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0",
					"-show_entries", "stream=codec_name,pix_fmt", "-of", "csv=p=0", result).Output()
				if err != nil {
					t.Fatalf("ffprobe failed: %v", err)
				}
				if got := strings.TrimSpace(string(info)); got != "h264,yuv420p" && got != "h264,nv12" {
					t.Errorf("output is %q, want 8-bit h264", got)
				}
			})
		}
	}
}
