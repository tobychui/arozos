package agi

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/robertkrimen/otto"
	uuid "github.com/satori/go.uuid"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/agi/static/ffmpegutil"
	"imuslab.com/arozos/mod/filesystem"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/user"
	"imuslab.com/arozos/mod/utils"
)

/*
	AJGI FFmpeg adaptor Library

	This is a library for allow the use of ffmpeg via the arozos virtualized layer
	without the danger of directly accessing the bash / shell interface.

	Author: tobychui

*/

func (g *Gateway) FFmpegLibRegister() {
	_, err := exec.LookPath("ffmpeg")
	if err != nil {
		logger.PrintAndLog("Agi", "ffmpeg not found in PATH", nil)
		return
	}
	err = g.RegisterLib("ffmpeg", g.injectFFmpegFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		return
	}
}

// deliverConvertedFile copies a converted file from the temp folder to where
// the script wants it and removes it from the temp folder, also on failure
func deliverConvertedFile(fsh *filesystem.FileSystemHandler, bufferPath string, routput string) error {
	src, err := os.Open(bufferPath)
	if err != nil {
		os.Remove(bufferPath)
		return err
	}
	err = fsh.FileSystemAbstraction.WriteStream(routput, src, 0775)
	src.Close() //before removing it: Windows keeps files that are still open
	os.Remove(bufferPath)
	return err
}

// ffmpegJobKey names the conversion that reports to a progress file. The drive
// is part of it, as the same path can be on several.
func ffmpegJobKey(fsh *filesystem.FileSystemHandler, rpath string) string {
	return fsh.UUID + ":" + rpath
}

// ffmpegProgress turns the progressFile argument of a conversion into what the
// converter reports to, nil when there is none. The file is written through the
// drive it is on, never as a path of the host, and a path the user may not
// write to raises an error in the script.
func (g *Gateway) ffmpegProgress(vm *otto.Otto, scriptFsh *filesystem.FileSystemHandler, u *user.User, argument otto.Value) *ffmpegutil.Progress {
	if argument.IsUndefined() || argument.IsNull() {
		return nil
	}
	vpath, err := argument.ToString()
	if err != nil || vpath == "" || vpath == "undefined" {
		return nil
	}
	vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)
	if !u.CanWrite(vpath) {
		g.raisePermissionDenied(vm, vpath)
	}
	fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
	if err != nil {
		g.RaiseError(vm, errNameFFmpeg, err)
	}
	return &ffmpegutil.Progress{
		JobKey: ffmpegJobKey(fsh, rpath),
		Write: func(snapshot []byte) {
			//Not worth failing the conversion for: the next one may get through
			fsh.FileSystemAbstraction.WriteStream(rpath, bytes.NewReader(snapshot), 0644) //nolint:errcheck
		},
	}
}

func (g *Gateway) injectFFmpegFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh
	//scriptPath := payload.ScriptPath
	//w := payload.Writer
	//r := payload.Request
	vm.Set("_ffmpeg_conv", func(call otto.FunctionCall) otto.Value {
		//Get the input and output filepath
		vinput, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		voutput, err := call.Argument(1).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		if voutput == "" {
			//Output filename not provided. Not sure what format to convert
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output filename not provided"))
		}

		compression, err := call.Argument(2).ToInteger()
		if err != nil {
			//Do not use compression
			compression = 0
		}

		//Rewrite the vpath if it is relative
		vinput = static.RelativeVpathRewrite(scriptFsh, vinput, vm, u)
		voutput = static.RelativeVpathRewrite(scriptFsh, voutput, vm, u)
		if !u.CanRead(vinput) || !u.CanWrite(voutput) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("Permission Denied"))
		}

		//Translate the virtual path to realpath for the input file
		inputFsh, rinput, err := static.VirtualPathToRealPath(vinput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		//Translate the virtual path to realpath for the output file
		outputFsh, routput, err := static.VirtualPathToRealPath(voutput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		//Buffer the file to tmp
		//Note that even for local disk, it still need to be buffered to make sure
		//permission is in-scope as well as to avoid locking a file by child-process
		bufferedFilepath, err := inputFsh.BufferRemoteToLocal(rinput)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		//fmt.Println(rinput, routput, bufferedFilepath)

		//Convert it to target format using ffmpeg
		outputTmpFilename := uuid.NewV4().String() + filepath.Ext(routput)
		outputBufferPath := filepath.Join(filepath.Dir(bufferedFilepath), outputTmpFilename)
		err = ffmpegutil.FFmpeg_conv(bufferedFilepath, outputBufferPath, int(compression))
		if err != nil {
			//FFmpeg conversion failed

			//Delete the buffered file and what was converted so far
			os.Remove(bufferedFilepath)
			os.Remove(outputBufferPath)
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		if !utils.FileExists(outputBufferPath) {
			//Fallback check, to see if the output file actually exists
			//Delete the buffered file
			os.Remove(bufferedFilepath)
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output file not found. Assume ffmpeg conversion failed"))
		}

		//Conversion completed

		//Delete the buffered file
		os.Remove(bufferedFilepath)

		//Upload the converted file to target disk
		if err := deliverConvertedFile(outputFsh, outputBufferPath, routput); err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		return otto.TrueValue()
	})

	// _ffmpeg_audio_conv(input, output, sampleRate, progressFile)
	// Converts audio (or strips audio from video).
	// sampleRate: target Hz, e.g. 44100; 0 keeps original.
	// progressFile: virtual path for the JSON progress file; omit or pass "" to disable.
	vm.Set("_ffmpeg_audio_conv", func(call otto.FunctionCall) otto.Value {
		vinput, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		voutput, err := call.Argument(1).ToString()
		if err != nil || voutput == "" || voutput == "undefined" {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output filename not provided"))
		}
		sampleRate, err := call.Argument(2).ToInteger()
		if err != nil || call.Argument(2).IsUndefined() {
			sampleRate = 0
		}

		vinput = static.RelativeVpathRewrite(scriptFsh, vinput, vm, u)
		voutput = static.RelativeVpathRewrite(scriptFsh, voutput, vm, u)
		if !u.CanRead(vinput) || !u.CanWrite(voutput) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("Permission Denied"))
		}

		inputFsh, rinput, err := static.VirtualPathToRealPath(vinput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		outputFsh, routput, err := static.VirtualPathToRealPath(voutput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		progress := g.ffmpegProgress(vm, scriptFsh, u, call.Argument(3))

		bufferedFilepath, err := inputFsh.BufferRemoteToLocal(rinput)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		outputTmpFilename := uuid.NewV4().String() + filepath.Ext(routput)
		outputBufferPath := filepath.Join(filepath.Dir(bufferedFilepath), outputTmpFilename)

		err = ffmpegutil.FFmpeg_audio_conv(bufferedFilepath, outputBufferPath, int(sampleRate), progress)
		os.Remove(bufferedFilepath)
		if err != nil {
			//Remove the partial output left behind by a failed or cancelled conversion
			os.Remove(outputBufferPath)
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		if !utils.FileExists(outputBufferPath) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output file not found after audio conversion"))
		}

		if err := deliverConvertedFile(outputFsh, outputBufferPath, routput); err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		return otto.TrueValue()
	})

	// _ffmpeg_image_conv(input, output, scaleFactor, compressionRate)
	// Converts an image file with optional uniform scaling and lossy compression.
	// scaleFactor: float multiplier for both dimensions (0.5 = half size); 0 or 1.0 = no change.
	// compressionRate: 0-100; only applied to lossy formats (JPEG, WebP); ignored for PNG/BMP/GIF.
	vm.Set("_ffmpeg_image_conv", func(call otto.FunctionCall) otto.Value {
		vinput, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		voutput, err := call.Argument(1).ToString()
		if err != nil || voutput == "" || voutput == "undefined" {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output filename not provided"))
		}
		scaleFactor, err := call.Argument(2).ToFloat()
		if err != nil || call.Argument(2).IsUndefined() {
			scaleFactor = 0
		}
		compressionRate, err := call.Argument(3).ToInteger()
		if err != nil || call.Argument(3).IsUndefined() {
			compressionRate = 0
		}

		vinput = static.RelativeVpathRewrite(scriptFsh, vinput, vm, u)
		voutput = static.RelativeVpathRewrite(scriptFsh, voutput, vm, u)
		if !u.CanRead(vinput) || !u.CanWrite(voutput) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("Permission Denied"))
		}

		inputFsh, rinput, err := static.VirtualPathToRealPath(vinput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		outputFsh, routput, err := static.VirtualPathToRealPath(voutput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		progress := g.ffmpegProgress(vm, scriptFsh, u, call.Argument(4))

		bufferedFilepath, err := inputFsh.BufferRemoteToLocal(rinput)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		outputTmpFilename := uuid.NewV4().String() + filepath.Ext(routput)
		outputBufferPath := filepath.Join(filepath.Dir(bufferedFilepath), outputTmpFilename)

		err = ffmpegutil.FFmpeg_image_conv(bufferedFilepath, outputBufferPath, scaleFactor, int(compressionRate), progress)
		os.Remove(bufferedFilepath)
		if err != nil {
			//Remove the partial output left behind by a failed or cancelled conversion
			os.Remove(outputBufferPath)
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		if !utils.FileExists(outputBufferPath) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output file not found after image conversion"))
		}

		if err := deliverConvertedFile(outputFsh, outputBufferPath, routput); err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		return otto.TrueValue()
	})

	// _ffmpeg_video_conv(input, output, resolution, compressionRate, progressFile)
	// Converts a video file with optional resolution scaling and CRF compression.
	// resolution: "144p", "240p", "360p", "480p", "576p", "720p", "1080p", "1440p", "2160p", "4k", "8k"; "" keeps original.
	// compressionRate: 0-100; mapped to CRF 1-51 (0 = encoder default, 100 = most compressed).
	// progressFile: virtual path for the JSON progress file; omit or pass "" to disable.
	vm.Set("_ffmpeg_video_conv", func(call otto.FunctionCall) otto.Value {
		vinput, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		voutput, err := call.Argument(1).ToString()
		if err != nil || voutput == "" || voutput == "undefined" {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output filename not provided"))
		}
		resolution := ""
		if !call.Argument(2).IsUndefined() {
			resolution, _ = call.Argument(2).ToString()
			if resolution == "undefined" {
				resolution = ""
			}
		}
		compressionRate, err := call.Argument(3).ToInteger()
		if err != nil || call.Argument(3).IsUndefined() {
			compressionRate = 0
		}

		vinput = static.RelativeVpathRewrite(scriptFsh, vinput, vm, u)
		voutput = static.RelativeVpathRewrite(scriptFsh, voutput, vm, u)
		if !u.CanRead(vinput) || !u.CanWrite(voutput) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("Permission Denied"))
		}

		inputFsh, rinput, err := static.VirtualPathToRealPath(vinput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		outputFsh, routput, err := static.VirtualPathToRealPath(voutput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		progress := g.ffmpegProgress(vm, scriptFsh, u, call.Argument(4))

		bufferedFilepath, err := inputFsh.BufferRemoteToLocal(rinput)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		outputTmpFilename := uuid.NewV4().String() + filepath.Ext(routput)
		outputBufferPath := filepath.Join(filepath.Dir(bufferedFilepath), outputTmpFilename)

		err = ffmpegutil.FFmpeg_video_conv(bufferedFilepath, outputBufferPath, resolution, int(compressionRate), progress)
		os.Remove(bufferedFilepath)
		if err != nil {
			//Remove the partial output left behind by a failed or cancelled conversion
			os.Remove(outputBufferPath)
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		if !utils.FileExists(outputBufferPath) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output file not found after video conversion"))
		}

		if err := deliverConvertedFile(outputFsh, outputBufferPath, routput); err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		return otto.TrueValue()
	})

	// _ffmpeg_conv_with_progress(input, output, progressFile)
	// Passes input directly to ffmpeg without format detection.
	// Suitable for cross-media conversions (e.g. mp4-->gif) or unknown format pairs.
	// progressFile: virtual path for the JSON progress file; omit or pass "" to disable.
	vm.Set("_ffmpeg_conv_with_progress", func(call otto.FunctionCall) otto.Value {
		vinput, err := call.Argument(0).ToString()
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		voutput, err := call.Argument(1).ToString()
		if err != nil || voutput == "" || voutput == "undefined" {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output filename not provided"))
		}

		vinput = static.RelativeVpathRewrite(scriptFsh, vinput, vm, u)
		voutput = static.RelativeVpathRewrite(scriptFsh, voutput, vm, u)
		if !u.CanRead(vinput) || !u.CanWrite(voutput) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("Permission Denied"))
		}

		inputFsh, rinput, err := static.VirtualPathToRealPath(vinput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		outputFsh, routput, err := static.VirtualPathToRealPath(voutput, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		progress := g.ffmpegProgress(vm, scriptFsh, u, call.Argument(2))

		bufferedFilepath, err := inputFsh.BufferRemoteToLocal(rinput)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		outputTmpFilename := uuid.NewV4().String() + filepath.Ext(routput)
		outputBufferPath := filepath.Join(filepath.Dir(bufferedFilepath), outputTmpFilename)

		err = ffmpegutil.FFmpeg_conv_with_progress(bufferedFilepath, outputBufferPath, progress)
		os.Remove(bufferedFilepath)
		if err != nil {
			//Remove the partial output left behind by a failed or cancelled conversion
			os.Remove(outputBufferPath)
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		if !utils.FileExists(outputBufferPath) {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("output file not found after conversion"))
		}

		if err := deliverConvertedFile(outputFsh, outputBufferPath, routput); err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}
		return otto.TrueValue()
	})

	// _ffmpeg_cancel(progressFile)
	// Stops the conversion that was started with the given progress file, no matter
	// which request or user script started it. Returns true if a running conversion
	// was found and terminated, false if it already finished or never had a progress
	// file. The cancelled conversion reports itself as a failed conversion.
	vm.Set("_ffmpeg_cancel", func(call otto.FunctionCall) otto.Value {
		vprogressFile, err := call.Argument(0).ToString()
		if err != nil || vprogressFile == "" || vprogressFile == "undefined" {
			return g.RaiseError(vm, errNameFFmpeg, errors.New("progress file not provided"))
		}

		vprogressFile = static.RelativeVpathRewrite(scriptFsh, vprogressFile, vm, u)
		if !u.CanWrite(vprogressFile) {
			//Only who could have started the conversion may stop it
			return g.raisePermissionDenied(vm, vprogressFile)
		}
		progressFsh, rprogressFile, err := static.VirtualPathToRealPath(vprogressFile, u)
		if err != nil {
			return g.RaiseError(vm, errNameFFmpeg, err)
		}

		if !ffmpegutil.CancelConversion(ffmpegJobKey(progressFsh, rprogressFile)) {
			return otto.FalseValue()
		}
		return otto.TrueValue()
	})

	vm.Run(`
		var ffmpeg = {};
		ffmpeg.convert = _ffmpeg_conv;
		ffmpeg.audioConvert = _ffmpeg_audio_conv;
		ffmpeg.imageConvert = _ffmpeg_image_conv;
		ffmpeg.videoConvert = _ffmpeg_video_conv;
		ffmpeg.convertWithProgress = _ffmpeg_conv_with_progress;
		ffmpeg.cancel = _ffmpeg_cancel;
	`)
}
