//go:build windows
// +build windows

package transcoder

/*
	hwaccel_windows.go

	On Windows, ffmpeg's h264_nvenc (NVIDIA), h264_qsv (Intel Quick Sync) and
	h264_amf (AMD AMF) encoders all accept plain system-memory frames
	directly, so no explicit hardware device/frames-context setup is needed
	(unlike VAAPI on Linux). NVIDIA is tried first as the most broadly capable
	path, then Intel Quick Sync, then AMD as the fallback for machines with
	neither.

	Intel gets two pipelines, best first. The first also decodes the source on
	the GPU, through D3D11VA, and copies the frames to system memory to be
	scaled there; for a 4K HEVC source that takes well over half of the load
	off the CPU. A source the GPU cannot decode is decoded on the CPU instead
	(decodecheck.go). Scaling stays on the CPU because vpp_qsv and scale_qsv could not
	allocate their frames on the UHD 630 this was tested on. The second only
	encodes on the GPU, for hosts where the first does not work.
*/

// qsvDecodeDevice names the D3D11 device the GPU decode pipeline opens.
const qsvDecodeDevice = "arozdx"

func candidateHWProfiles() []*hwEncoderProfile {
	return []*hwEncoderProfile{
		{
			Name:        "NVIDIA NVENC",
			Codec:       "h264_nvenc",
			ScaleFilter: nv12ScaleFilter,
			// -forced-idr: NVENC turns -force_key_frames into plain I-frames,
			// which the HLS muxer cannot cut on, so segments fall back to its
			// 250-frame GOP (~10s) and every seek has to wait for one.
			EncodeArgs: []string{"-preset", "fast", "-forced-idr", "1"},
		},
		{
			Name:  "Quick Sync (QSV)",
			Codec: "h264_qsv",
			// 0x8086 is Intel: without it the decoder opens the first GPU,
			// which may be another vendor's card. An ffmpeg that does not
			// know the option, or a host without an Intel GPU, fails the
			// probe and leaves the encode-only profile below.
			PreInput:    []string{"-init_hw_device", "d3d11va=" + qsvDecodeDevice + ":,vendor_id=0x8086"},
			DecodeArgs:  []string{"-hwaccel", "d3d11va", "-hwaccel_device", qsvDecodeDevice},
			GPUFormat:   "d3d11",
			ScaleFilter: nv12FirstScaleFilter,
			EncodeArgs:  []string{"-preset", "fast", "-forced_idr", "1"},
		},
		{
			Name:        "Quick Sync (QSV)" + cpuDecodingSuffix,
			Codec:       "h264_qsv",
			ScaleFilter: nv12ScaleFilter,
			// -forced_idr: same reason as NVENC above, but QSV spells the
			// option with an underscore.
			EncodeArgs: []string{"-preset", "fast", "-forced_idr", "1"},
		},
		{
			Name:        "AMD AMF",
			Codec:       "h264_amf",
			ScaleFilter: nv12ScaleFilter,
			EncodeArgs:  []string{"-quality", "speed", "-usage", "transcoding"},
		},
	}
}

// nv12FirstScaleFilter is nv12ScaleFilter with the conversion in front of the
// scaling. A 10-bit source comes out of the GPU decoder as P010, which ffmpeg
// scales so slowly that a 4K film fell below playback speed; scaling 8-bit NV12
// takes about half the time and looks the same.
func nv12FirstScaleFilter(scale string) string {
	if scale == "" {
		return "format=nv12"
	}
	return "format=nv12," + scale
}
