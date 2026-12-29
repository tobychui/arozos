package transcoder

/*
	Transcoder.go

	This module handle real-time transcoding of media files
	that is not supported by playing on web.
*/

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"imuslab.com/arozos/mod/info/logger"
)

type TranscodeOutputResolution string

// Output resolutions offered by the player; see quality.go for what each means.
const (
	TranscodeResolution_360p     TranscodeOutputResolution = "360p"
	TranscodeResolution_480p     TranscodeOutputResolution = "480p"
	TranscodeResolution_720p     TranscodeOutputResolution = "720p"
	TranscodeResolution_1080p    TranscodeOutputResolution = "1080p"
	TranscodeResolution_original TranscodeOutputResolution = ""
)

// Transcode and stream the given file. Make sure ffmpeg is installed before calling to transcoder.
// startTime is a seek offset in seconds; pass 0 to start from the beginning.
// When the host has a usable hardware H.264 encoder - NVENC / VAAPI / Quick
// Sync / AMF on Linux and Windows, VideoToolbox on macOS - it is used in place
// of libx264 to keep CPU load down (probed once and cached by
// getHWEncoderProfiles); otherwise this falls back to the original software
// path. With VAAPI and Quick Sync the source is decoded on the GPU as well,
// which is what keeps an HEVC source from saturating a low-end CPU.
//
// A pipeline that fails before sending a single byte (see transcodeChain) is
// retried with the next one, and if every one fails the client gets an error
// rather than an empty response it would wait on forever.
func TranscodeAndStream(w http.ResponseWriter, r *http.Request, inputFile string, resolution TranscodeOutputResolution, startTime float64) {
	if _, err := resolutionScaleFilter(resolution); err != nil {
		http.Error(w, "Invalid resolution parameter", http.StatusBadRequest)
		return
	}

	// Set response headers for streaming MP4 video. Nothing is sent until the
	// first byte of video, so they are withdrawn again if no attempt succeeds.
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("Transfer-Encoding", "chunked")
	w.Header().Set("Cache-Control", "public, max-age=3600, s-maxage=3600, must-revalidate")
	w.Header().Set("Accept-Ranges", "bytes")

	chain := transcodeChainFor(inputFile)
	wrote, err := runWithFallback(chain, func(hw *hwEncoderProfile) (bool, error) {
		if hw != chain[0] {
			logAttempt(hw)
		}
		args, err := buildMP4Args(inputFile, resolution, startTime, hw)
		if err != nil {
			return false, err
		}
		return streamMP4(w, r, args)
	}, func(hw *hwEncoderProfile, err error) {
		logger.PrintAndLog("Transcoder", profileName(hw)+" failed, switching to the next encoder", err)
	}, func() bool {
		return r.Context().Err() != nil
	})

	if !wrote && err != nil && r.Context().Err() == nil {
		for _, header := range []string{"Content-Type", "Transfer-Encoding", "Cache-Control", "Accept-Ranges"} {
			w.Header().Del(header)
		}
		logger.PrintAndLog("Transcoder", "Every encoder failed to transcode "+inputFile, err)
		http.Error(w, "Failed to transcode video", http.StatusInternalServerError)
		return
	}
	logger.PrintAndLog("Transcoder", "[Media Server] Transcode client disconnected", nil)
}

// profileName names a transcodeChain entry for logs; nil is libx264.
func profileName(hw *hwEncoderProfile) string {
	if hw == nil {
		return "software (libx264)"
	}
	return hw.Name
}

// logAttempt records which encoder a transcode is about to use.
func logAttempt(hw *hwEncoderProfile) {
	logger.PrintAndLog("Transcoder", "Trying to start transcoding with "+profileName(hw), nil)
}

// runWithFallback runs attempt with each entry of chain in turn until one
// produces output, ends without an error, the request is cancelled, or the
// chain runs out. It reports whether any attempt produced output and the last
// attempt's error. failed is called for every attempt that is followed by
// another.
func runWithFallback(chain []*hwEncoderProfile, attempt func(*hwEncoderProfile) (bool, error), failed func(*hwEncoderProfile, error), cancelled func() bool) (bool, error) {
	var err error
	for i, hw := range chain {
		var wrote bool
		wrote, err = attempt(hw)
		// A clean exit with no output (a start offset past the end of the
		// file) is not something another encoder would do better.
		if wrote || err == nil || cancelled() {
			return wrote, err
		}
		if i < len(chain)-1 {
			failed(hw, err)
		}
	}
	return false, err
}

// countingWriter remembers whether anything has been written through it.
type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// streamMP4 runs one ffmpeg with the given arguments and copies its output to
// the response until it finishes or the client goes away. It reports whether
// any video reached the client, and ffmpeg's error if it failed.
func streamMP4(w http.ResponseWriter, r *http.Request, args []string) (bool, error) {
	cmd := exec.Command("ffmpeg", args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return false, err
	}
	// Only the end of stderr is kept: it holds the reason for a failure,
	// while the start is the banner and the full stream listing.
	stderr := &tailBuffer{}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return false, err
	}

	// Kill ffmpeg when the client goes away; the copy below then ends too.
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		select {
		case <-r.Context().Done():
			time.Sleep(300 * time.Millisecond)
			cmd.Process.Kill()
		case <-finished:
		}
	}()

	out := &countingWriter{w: w}
	if _, err := io.Copy(out, stdout); err != nil {
		cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if waitErr != nil && r.Context().Err() == nil {
		logger.PrintAndLog("Transcoder", "FFmpeg exited with an error: "+strings.TrimSpace(stderr.String()), waitErr)
	}
	return out.n > 0, waitErr
}

// buildMP4Args assembles the ffmpeg command line of TranscodeAndStream: the
// hardware profile when one is given, libx264 otherwise, muxed into a
// fragmented MP4 on stdout. buildHLSArgs is its HLS counterpart.
func buildMP4Args(inputFile string, resolution TranscodeOutputResolution, startTime float64, hw *hwEncoderProfile) ([]string, error) {
	scale, err := resolutionScaleFilter(resolution)
	if err != nil {
		return nil, err
	}

	var preInputArgs []string
	if startTime > 0.001 {
		preInputArgs = append(preInputArgs, "-ss", fmt.Sprintf("%.3f", startTime))
	}

	var videoCodecArgs []string
	var vf string
	if hw != nil {
		preInputArgs = append(append([]string{}, hw.PreInput...), preInputArgs...)
		preInputArgs = append(preInputArgs, hw.DecodeArgs...)
		vf = hw.ScaleFilter(scale)
		videoCodecArgs = append([]string{"-vcodec", hw.Codec}, hw.EncodeArgs...)
		videoCodecArgs = append(videoCodecArgs, rateControlArgs(resolution, true)...)
	} else {
		vf = scale
		// -pix_fmt yuv420p is not optional. libx264 otherwise matches the source
		// bit depth, so a 10-bit input (routine in anime releases) produces a
		// High 10 stream that Chrome and Firefox cannot decode — the transcode
		// would appear to succeed and then fail to play, which is the whole
		// problem transcoding exists to avoid.
		videoCodecArgs = []string{"-vcodec", "libx264", "-preset", "superfast", "-pix_fmt", "yuv420p"}
		videoCodecArgs = append(videoCodecArgs, rateControlArgs(resolution, false)...)
	}

	middleArgs := []string{"-i", inputFile}
	if vf != "" {
		middleArgs = append(middleArgs, "-vf", vf)
	}

	transcodeFormatArgs := []string{"-f", "mp4"}
	transcodeFormatArgs = append(transcodeFormatArgs, videoCodecArgs...)
	transcodeFormatArgs = append(transcodeFormatArgs, "-g", "60", "-movflags", "frag_keyframe+empty_moov+faststart", "pipe:1")

	var args []string
	args = append(args, preInputArgs...)
	args = append(args, middleArgs...)
	args = append(args, transcodeFormatArgs...)
	return args, nil
}

type TranscodeAudioSampleRate int

const (
	TranscodeAudio_16kHz TranscodeAudioSampleRate = 16000
	TranscodeAudio_24kHz TranscodeAudioSampleRate = 24000
	TranscodeAudio_48kHz TranscodeAudioSampleRate = 48000
)

// TranscodeAndStreamAudio transcodes an audio file to MP3 and streams it.
// startTime is the seek offset in seconds; pass 0 to start from the beginning.
func TranscodeAndStreamAudio(w http.ResponseWriter, r *http.Request, inputFile string, sampleRate TranscodeAudioSampleRate, startTime float64) {
	var args []string
	if startTime > 0.001 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", startTime))
	}
	args = append(args,
		"-i", inputFile,
		"-vn",
		"-acodec", "libmp3lame",
		"-ar", fmt.Sprintf("%d", int(sampleRate)),
		"-b:a", "128k",
		"-f", "mp3",
		"pipe:1",
	)
	cmd := exec.Command("ffmpeg", args...)

	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("Transfer-Encoding", "chunked")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		http.Error(w, "Failed to create output pipe", http.StatusInternalServerError)
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		http.Error(w, "Failed to create error pipe", http.StatusInternalServerError)
		return
	}
	if err := cmd.Start(); err != nil {
		http.Error(w, "Failed to start FFmpeg", http.StatusInternalServerError)
		return
	}

	// Buffered so both the natural-end goroutine and the client-disconnect goroutine
	// can send without blocking — only the first signal is consumed.
	done := make(chan struct{}, 2)

	go func() {
		<-r.Context().Done()
		time.Sleep(300 * time.Millisecond)
		cmd.Process.Kill()
		done <- struct{}{}
	}()

	go func() {
		if _, err := io.Copy(w, stdout); err != nil {
			cmd.Process.Kill()
		}
		// Signal even on a clean finish so the handler returns and the HTTP
		// chunked-transfer terminator (final zero-length frame) is flushed to
		// the client.  Without this the browser never receives EOF and the
		// audio element's 'ended' event does not fire reliably.
		done <- struct{}{}
	}()

	go func() {
		errOutput, _ := io.ReadAll(stderr)
		if len(errOutput) > 0 {
			logger.PrintAndLog("Transcoder", fmt.Sprintf("FFmpeg audio error output: %s", string(errOutput)), nil)
		}
	}()

	go func() {
		if err := cmd.Wait(); err != nil {
			logger.PrintAndLog("Transcoder", fmt.Sprintf("FFmpeg audio process exited: %v", err), nil)
		}
	}()

	<-done
	logger.PrintAndLog("Transcoder", "[Media Server] Audio transcode client disconnected", nil)
}

// GetAudioDuration returns the duration of a local audio file in seconds using ffprobe.
func GetAudioDuration(inputFile string) (float64, error) {
	cmd := exec.Command("ffprobe",
		"-v", "quiet",
		"-print_format", "json",
		"-show_format",
		inputFile,
	)
	output, err := cmd.Output()
	if err != nil {
		return 0, fmt.Errorf("ffprobe failed: %w", err)
	}

	var result struct {
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if err := json.Unmarshal(output, &result); err != nil {
		return 0, fmt.Errorf("failed to parse ffprobe output: %w", err)
	}

	duration, err := strconv.ParseFloat(result.Format.Duration, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid duration value: %w", err)
	}
	return duration, nil
}
