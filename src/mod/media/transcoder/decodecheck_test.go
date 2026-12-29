package transcoder

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestAdaptChain verifies GPU decoding is only taken out of the profiles that
// cannot decode the source, and that the shared profiles are left alone.
func TestAdaptChain(t *testing.T) {
	encodeOnly := &hwEncoderProfile{Name: "encode only"}
	able := &hwEncoderProfile{Name: "able", DecodeArgs: []string{"-hwaccel", "x"}}
	unable := &hwEncoderProfile{Name: "unable", DecodeArgs: []string{"-hwaccel", "x"}}
	canDecode := func(hw *hwEncoderProfile) bool {
		if hw == nil || len(hw.DecodeArgs) == 0 {
			t.Error("checked an entry that does not decode on the GPU")
		}
		return hw != unable
	}

	chain := adaptChain([]*hwEncoderProfile{encodeOnly, able, nil}, canDecode)
	if len(chain) != 3 || chain[0] != encodeOnly || chain[1] != able || chain[2] != nil {
		t.Errorf("adaptChain() changed a chain that works: %v", names(chain))
	}

	// What is left of "unable" is the same as this one, so it is not kept twice
	same := &hwEncoderProfile{Name: "unable" + cpuDecodingSuffix}
	chain = adaptChain([]*hwEncoderProfile{unable, same, able, nil}, canDecode)
	if len(chain) != 3 || chain[1] != able || chain[2] != nil {
		t.Fatalf("adaptChain() = %v, want the adapted profile, able and software", names(chain))
	}
	if chain[0].Name != same.Name || len(chain[0].DecodeArgs) != 0 {
		t.Errorf("first entry = %+v, want it to keep encoding but not decode on the GPU", chain[0])
	}
	if len(unable.DecodeArgs) == 0 || unable.Name != "unable" {
		t.Error("the shared profile was modified")
	}
}

// TestDecodeCheckArgs verifies the check accepts frames in GPU memory only and
// cannot read through a whole film.
func TestDecodeCheckArgs(t *testing.T) {
	hw := vaapiProfiles(vaapiDefaultRenderNode)[2]
	joined := strings.Join(decodeCheckArgs(hw, "in.mkv"), " ")
	for _, want := range []string{
		"-xerror", "-vaapi_device " + vaapiDefaultRenderNode, "-hwaccel vaapi",
		"-hwaccel_output_format vaapi -t 10 -i in.mkv", "-frames:v 1", "-vf format=vaapi",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("decodeCheckArgs() = %q, want it to contain %q", joined, want)
		}
	}
}

// TestDecodeProfilesNameGPUFormat verifies every profile that decodes on the
// GPU can be checked.
func TestDecodeProfilesNameGPUFormat(t *testing.T) {
	for _, hw := range append(candidateHWProfiles(), vaapiProfiles(vaapiDefaultRenderNode)...) {
		if (len(hw.DecodeArgs) > 0) != (hw.GPUFormat != "") {
			t.Errorf("%s: DecodeArgs %v but GPUFormat %q", hw.Name, hw.DecodeArgs, hw.GPUFormat)
		}
	}
}

// TestDecodeCheckKey verifies a replaced file is checked again.
func TestDecodeCheckKey(t *testing.T) {
	hw := &hwEncoderProfile{}
	path := filepath.Join(t.TempDir(), "a.mkv")
	if err := os.WriteFile(path, []byte("one"), 0644); err != nil {
		t.Fatal(err)
	}
	before := decodeCheckKey(hw, path)
	if before != decodeCheckKey(hw, path) {
		t.Error("the key of an unchanged file is not stable")
	}
	if err := os.WriteFile(path, []byte("longer"), 0644); err != nil {
		t.Fatal(err)
	}
	if before == decodeCheckKey(hw, path) {
		t.Error("a replaced file kept its key")
	}
}

// TestAV1AlwaysPlays transcodes an AV1 file through HLS the way a player does.
// On a GPU without AV1 decoding this used to end in a timeout.
func TestAV1AlwaysPlays(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed on this host")
	}
	source := filepath.Join(t.TempDir(), "source.mkv")
	if output, err := exec.Command("ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=6",
		"-c:v", "libsvtav1", "-preset", "12", "-pix_fmt", "yuv420p10le", source).CombinedOutput(); err != nil {
		t.Skipf("could not generate an AV1 clip: %v (%s)", err, output)
	}
	m, err := NewHLSManager(t.TempDir(), "/seg")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	first := transcodeChainFor(source)[0]
	session, err := m.GetOrCreate("alice", "tab", source, TranscodeResolution_original, 0)
	if err != nil {
		t.Fatal(err)
	}
	session.mu.Lock()
	started := session.cmd
	session.mu.Unlock()
	if err := session.WaitForPlaylist(20 * time.Second); err != nil {
		t.Fatalf("no playable stream with %s: %v (%s)", profileName(first), err, session.StderrTail())
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.cmd != started {
		t.Error("the first attempt failed, want the right decoder picked up front")
	}
}
