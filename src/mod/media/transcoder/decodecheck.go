package transcoder

/*
	decodecheck.go

	Finds out whether the GPU can decode a particular file before a transcode
	asks it to.

	ffmpeg only recovers on its own for codecs whose decoder also works in
	software. AV1 is not one of them: with -hwaccel ffmpeg picks its built-in
	AV1 decoder, which has no software path, so on a GPU without AV1 support
	every packet of the file fails. It still reads the file to the end, and the
	player gives up long before the next encoder gets its turn. Decoding one
	frame first takes a fraction of a second and settles it.
*/

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

const (
	// decodeCheckTimeout bounds the check, for a source on a slow disk.
	decodeCheckTimeout = 8 * time.Second
	// decodeCheckCacheSize bounds how many answers are remembered.
	decodeCheckCacheSize = 256
)

// decodeChecks remembers the answers, since every seek starts a transcode of
// the same file again.
var decodeChecks = struct {
	sync.Mutex
	results map[string]bool
}{results: map[string]bool{}}

// cpuDecodingSuffix ends the name of a profile that only encodes on the GPU.
const cpuDecodingSuffix = " with CPU decoding"

// transcodeChainFor is transcodeChain for one source: a profile that decodes on
// the GPU is told to decode on the CPU when the GPU cannot decode this file. It
// logs how the first attempt is about to run.
func transcodeChainFor(inputFile string) []*hwEncoderProfile {
	chain := transcodeChain()
	logAttempt(chain[0])
	adapted := adaptChain(chain, func(hw *hwEncoderProfile) bool {
		return gpuCanDecode(hw, inputFile)
	})
	if adapted[0] != chain[0] {
		logger.PrintAndLog("Transcoder", "GPU cannot decode "+filepath.Base(inputFile)+", switching to CPU decoding", nil)
	}
	return adapted
}

// adaptChain returns chain with GPU decoding taken out of every profile whose
// device cannot decode the source. The profiles are shared by all transcodes,
// so they are copied, never modified. An entry this makes the same as an
// earlier one is dropped, as trying it again would fail the same way.
func adaptChain(chain []*hwEncoderProfile, canDecode func(*hwEncoderProfile) bool) []*hwEncoderProfile {
	var adapted []*hwEncoderProfile
	seen := map[string]bool{}
	for _, hw := range chain {
		if hw != nil && len(hw.DecodeArgs) > 0 && !canDecode(hw) {
			cpuDecode := *hw
			cpuDecode.Name += cpuDecodingSuffix
			cpuDecode.DecodeArgs = nil
			hw = &cpuDecode
		}
		if name := profileName(hw); !seen[name] {
			seen[name] = true
			adapted = append(adapted, hw)
		}
	}
	return adapted
}

// gpuCanDecode reports whether the profile's GPU decodes the given file. A file
// that cannot be checked in time counts as one it cannot decode, as decoding on
// the CPU always works.
func gpuCanDecode(hw *hwEncoderProfile, inputFile string) bool {
	key := decodeCheckKey(hw, inputFile)
	decodeChecks.Lock()
	result, known := decodeChecks.results[key]
	decodeChecks.Unlock()
	if known {
		return result
	}

	ctx, cancel := context.WithTimeout(context.Background(), decodeCheckTimeout)
	defer cancel()
	result = exec.CommandContext(ctx, "ffmpeg", decodeCheckArgs(hw, inputFile)...).Run() == nil
	if ctx.Err() != nil {
		return false // says nothing about the file, so it is not remembered
	}

	decodeChecks.Lock()
	if len(decodeChecks.results) >= decodeCheckCacheSize {
		decodeChecks.results = map[string]bool{}
	}
	decodeChecks.results[key] = result
	decodeChecks.Unlock()
	return result
}

// decodeCheckKey identifies a file as it is now on one device, so a file that
// is replaced is checked again.
func decodeCheckKey(hw *hwEncoderProfile, inputFile string) string {
	version := ""
	if info, err := os.Stat(inputFile); err == nil {
		version = fmt.Sprintf("%d-%d", info.Size(), info.ModTime().UnixNano())
	}
	return strings.Join([]string{strings.Join(hw.PreInput, " "), inputFile, version}, "\x00")
}

// decodeCheckArgs builds the command that decodes a single frame. The format
// filter accepts frames in GPU memory only, so the check also fails when ffmpeg
// quietly decodes in software. -xerror and -t stop it from reading through a
// whole film that yields no frame.
func decodeCheckArgs(hw *hwEncoderProfile, inputFile string) []string {
	args := []string{"-hide_banner", "-loglevel", "error", "-xerror"}
	args = append(args, hw.PreInput...)
	args = append(args, hw.DecodeArgs...)
	return append(args, "-hwaccel_output_format", hw.GPUFormat, "-t", "10", "-i", inputFile,
		"-map", "0:v:0", "-frames:v", "1", "-vf", "format="+hw.GPUFormat, "-f", "null", "-")
}
