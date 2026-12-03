package audio

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"strings"
	"testing"
	"time"
)

// encodeSample writes v (-1..1) as one sample of the given encoding
func encodeSample(code uint16, bits int, v float64) []byte {
	b := make([]byte, bits/8)
	if code == wavFormatFloat {
		if bits == 32 {
			binary.LittleEndian.PutUint32(b, math.Float32bits(float32(v)))
		} else {
			binary.LittleEndian.PutUint64(b, math.Float64bits(v))
		}
		return b
	}
	switch bits {
	case 8:
		b[0] = byte(int(math.Round(v*127)) + 128)
	case 16:
		binary.LittleEndian.PutUint16(b, uint16(int16(math.Round(v*32767))))
	case 24:
		s := int32(math.Round(v * 8388607))
		b[0], b[1], b[2] = byte(s), byte(s>>8), byte(s>>16)
	case 32:
		binary.LittleEndian.PutUint32(b, uint32(int32(math.Round(v*2147483647))))
	}
	return b
}

// fmtChunk builds the fields of a fmt chunk; extensible adds the 24 byte
// extension whose GUID carries the real code
func fmtChunk(code uint16, channels, rate, bits int, extensible bool) []byte {
	b := make([]byte, 16)
	tag := code
	if extensible {
		tag = wavFormatExtensible
	}
	binary.LittleEndian.PutUint16(b[0:], tag)
	binary.LittleEndian.PutUint16(b[2:], uint16(channels))
	binary.LittleEndian.PutUint32(b[4:], uint32(rate))
	binary.LittleEndian.PutUint32(b[8:], uint32(rate*channels*bits/8))
	binary.LittleEndian.PutUint16(b[12:], uint16(channels*bits/8))
	binary.LittleEndian.PutUint16(b[14:], uint16(bits))
	if extensible {
		ext := make([]byte, 24)
		binary.LittleEndian.PutUint16(ext[0:], 22)
		binary.LittleEndian.PutUint16(ext[2:], uint16(bits))
		binary.LittleEndian.PutUint16(ext[8:], code)
		b = append(b, ext...)
	}
	return b
}

// chunk is one RIFF chunk, padded to an even size
func chunk(id string, data []byte) []byte {
	b := append([]byte(id), make([]byte, 4)...)
	binary.LittleEndian.PutUint32(b[4:], uint32(len(data)))
	b = append(b, data...)
	if len(data)%2 == 1 {
		b = append(b, 0)
	}
	return b
}

// riff wraps chunks into a WAV file
func riff(chunks ...[]byte) []byte {
	body := []byte("WAVE")
	for _, c := range chunks {
		body = append(body, c...)
	}
	out := append([]byte("RIFF"), make([]byte, 4)...)
	binary.LittleEndian.PutUint32(out[4:], uint32(len(body)))
	return append(out, body...)
}

// makeWAV builds a WAV file of frames frames, every sample at level
func makeWAV(t *testing.T, code uint16, channels, rate, bits, frames int, level float64) []byte {
	t.Helper()
	data := make([]byte, 0, frames*channels*bits/8)
	for i := 0; i < frames; i++ {
		for c := 0; c < channels; c++ {
			data = append(data, encodeSample(code, bits, level)...)
		}
	}
	return riff(chunk("fmt ", fmtChunk(code, channels, rate, bits, false)), chunk("data", data))
}

// readFrames decodes all of a PCM stream into stereo frames
func readFrames(t *testing.T, r io.Reader) [][2]int16 {
	t.Helper()
	raw, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("reading PCM: %v", err)
	}
	if len(raw)%bytesPerFrame != 0 {
		t.Fatalf("PCM of %d bytes is not whole frames", len(raw))
	}
	out := make([][2]int16, len(raw)/bytesPerFrame)
	for i := range out {
		out[i][0] = int16(binary.LittleEndian.Uint16(raw[i*4:]))
		out[i][1] = int16(binary.LittleEndian.Uint16(raw[i*4+2:]))
	}
	return out
}

func near(a, b int16, tolerance int) bool {
	d := int(a) - int(b)
	return d >= -tolerance && d <= tolerance
}

func TestDecodeWAVFormats(t *testing.T) {
	cases := []struct {
		name       string
		code       uint16
		channels   int
		bits       int
		extensible bool
	}{
		{"8 bit mono", wavFormatPCM, 1, 8, false},
		{"16 bit stereo", wavFormatPCM, 2, 16, false},
		{"24 bit stereo", wavFormatPCM, 2, 24, false},
		{"32 bit mono", wavFormatPCM, 1, 32, false},
		{"float32 stereo", wavFormatFloat, 2, 32, false},
		{"float64 mono", wavFormatFloat, 1, 64, false},
		{"extensible 16 bit 6 channels", wavFormatPCM, 6, 16, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			//Left at +0.5, right at -0.25, so channel order shows
			var data []byte
			for i := 0; i < 100; i++ {
				for ch := 0; ch < c.channels; ch++ {
					level := 0.5
					if ch == 1 {
						level = -0.25
					}
					data = append(data, encodeSample(c.code, c.bits, level)...)
				}
			}
			file := riff(chunk("fmt ", fmtChunk(c.code, c.channels, SampleRate, c.bits, c.extensible)), chunk("data", data))
			src, err := decodeWAV(bytes.NewReader(file))
			if err != nil {
				t.Fatalf("decodeWAV: %v", err)
			}
			if want := durationOf(100, SampleRate); src.duration != want {
				t.Errorf("duration = %s, want %s", src.duration, want)
			}
			frames := readFrames(t, src.pcm)
			if len(frames) != 100 {
				t.Fatalf("got %d frames, want 100", len(frames))
			}
			wantRight := int16(-8192)
			if c.channels == 1 {
				wantRight = 16384
			}
			//8 bit samples lose the low byte
			tolerance := 2
			if c.bits == 8 {
				tolerance = 300
			}
			if !near(frames[0][0], 16384, tolerance) || !near(frames[0][1], wantRight, tolerance) {
				t.Errorf("first frame = %v, want about [16384 %d]", frames[0], wantRight)
			}
		})
	}
}

func TestDecodeWAVSkipsOtherChunks(t *testing.T) {
	data := bytes.Repeat(encodeSample(wavFormatPCM, 16, 0.5), 10)
	//An odd sized LIST chunk before the format and a fact chunk after it
	file := riff(chunk("LIST", []byte("INFOabc")), chunk("fmt ", fmtChunk(wavFormatPCM, 1, SampleRate, 16, false)), chunk("fact", []byte{1, 2, 3, 4}), chunk("data", data))
	src, err := decodeWAV(bytes.NewReader(file))
	if err != nil {
		t.Fatalf("decodeWAV: %v", err)
	}
	if n := len(readFrames(t, src.pcm)); n != 10 {
		t.Errorf("got %d frames, want 10", n)
	}
}

func TestDecodeWAVErrors(t *testing.T) {
	pcm := chunk("data", make([]byte, 8))
	cases := []struct {
		name string
		file []byte
		want string
	}{
		{"empty", nil, "not a WAV file"},
		{"not riff", []byte("ID3\x03 an mp3 maybe..."), "not a WAV file"},
		{"no data", riff(chunk("fmt ", fmtChunk(wavFormatPCM, 1, SampleRate, 16, false))), "no sound data"},
		{"data before format", riff(pcm), "before its format"},
		{"12 bit", riff(chunk("fmt ", fmtChunk(wavFormatPCM, 1, SampleRate, 12, false)), pcm), "not supported"},
		{"no channels", riff(chunk("fmt ", fmtChunk(wavFormatPCM, 0, SampleRate, 16, false)), pcm), "channels"},
		{"rate too low", riff(chunk("fmt ", fmtChunk(wavFormatPCM, 1, 4000, 16, false)), pcm), "sample rate"},
		{"compressed", riff(chunk("fmt ", fmtChunk(2, 1, SampleRate, 16, false)), pcm), "not supported"},
		{"short format", riff(chunk("fmt ", make([]byte, 8)), pcm), "damaged"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := decodeWAV(bytes.NewReader(c.file))
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("error = %v, want one containing %q", err, c.want)
			}
		})
	}
}

func TestDecodeWAVCutOffLastFrame(t *testing.T) {
	data := bytes.Repeat(encodeSample(wavFormatPCM, 16, 0.5), 5)
	file := riff(chunk("fmt ", fmtChunk(wavFormatPCM, 2, SampleRate, 16, false)), chunk("data", data))
	src, err := decodeWAV(bytes.NewReader(file))
	if err != nil {
		t.Fatalf("decodeWAV: %v", err)
	}
	//5 mono sized samples are 2 whole stereo frames and half of a third
	if n := len(readFrames(t, src.pcm)); n != 2 {
		t.Errorf("got %d frames, want 2", n)
	}
}

// sliceSource yields fixed frames
type sliceSource struct {
	frames [][2]int16
}

func (s *sliceSource) frame() (int16, int16, error) {
	if len(s.frames) == 0 {
		return 0, 0, io.EOF
	}
	f := s.frames[0]
	s.frames = s.frames[1:]
	return f[0], f[1], nil
}

func TestResampler(t *testing.T) {
	cases := []struct {
		name string
		rate int
		in   [][2]int16
		want [][2]int16
	}{
		{"same rate passes through", SampleRate, [][2]int16{{1, 2}, {3, 4}}, [][2]int16{{1, 2}, {3, 4}}},
		{"half rate interpolates", SampleRate / 2, [][2]int16{{0, 0}, {1000, -1000}}, [][2]int16{{0, 0}, {500, -500}, {1000, -1000}, {1000, -1000}}},
		{"double rate skips", SampleRate * 2, [][2]int16{{0, 0}, {10, 10}, {20, 20}, {30, 30}}, [][2]int16{{0, 0}, {20, 20}}},
		{"empty", 22050, nil, [][2]int16{}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := readFrames(t, newResampler(&sliceSource{frames: c.in}, c.rate))
			if len(got) != len(c.want) {
				t.Fatalf("got %d frames %v, want %v", len(got), got, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Errorf("frame %d = %v, want %v", i, got[i], c.want[i])
				}
			}
		})
	}
}

// A 1 s file at 8 kHz becomes about 1 s at SampleRate
func TestResamplerKeepsDuration(t *testing.T) {
	src, err := decodeWAV(bytes.NewReader(makeWAV(t, wavFormatPCM, 1, 8000, 16, 8000, 0.1)))
	if err != nil {
		t.Fatalf("decodeWAV: %v", err)
	}
	if src.duration != time.Second {
		t.Errorf("duration = %s, want 1s", src.duration)
	}
	n := len(readFrames(t, src.pcm))
	if n < SampleRate-10 || n > SampleRate+10 {
		t.Errorf("got %d frames, want about %d", n, SampleRate)
	}
}

func TestDecodeMP3Rejects(t *testing.T) {
	_, err := decodeMP3(bytes.NewReader([]byte("this is not an mp3 file at all")))
	if err == nil {
		t.Error("decodeMP3 accepted text")
	}
}

func TestFormatOf(t *testing.T) {
	cases := []struct {
		name    string
		want    string
		wantErr bool
	}{
		{"alarm.wav", "wav", false},
		{"ALARM.WAVE", "wav", false},
		{"user:/Music/siren.mp3", "mp3", false},
		{"song.ogg", "", true},
		{"noext", "", true},
	}
	for _, c := range cases {
		got, err := formatOf(c.name)
		if (err != nil) != c.wantErr || got != c.want {
			t.Errorf("formatOf(%q) = %q, %v; want %q, error %v", c.name, got, err, c.want, c.wantErr)
		}
	}
}
