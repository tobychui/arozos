package audio

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"path/filepath"
	"strings"
	"time"

	"github.com/hajimehoshi/go-mp3"
)

// source is a decoded sound: sound card PCM read as it plays
type source struct {
	pcm      io.Reader
	duration time.Duration
}

// formatOf picks the decoder from the file name
func formatOf(name string) (string, error) {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".wav", ".wave":
		return "wav", nil
	case ".mp3":
		return "mp3", nil
	}
	return "", fmt.Errorf("unsupported sound file %q: use WAV or MP3", filepath.Base(name))
}

// decode reads the header of a sound file and returns its PCM stream
func decode(format string, r io.ReadSeeker) (*source, error) {
	switch format {
	case "wav":
		return decodeWAV(r)
	case "mp3":
		return decodeMP3(r)
	}
	return nil, fmt.Errorf("unsupported sound format %q", format)
}

// frameSource yields stereo frames until io.EOF
type frameSource interface {
	frame() (l, r int16, err error)
}

// durationOf frames at rate
func durationOf(frames int64, rate int) time.Duration {
	if rate <= 0 {
		return 0
	}
	return time.Duration(float64(frames) / float64(rate) * float64(time.Second))
}

/*
	WAV
*/

const (
	wavFormatPCM        = 1
	wavFormatFloat      = 3
	wavFormatExtensible = 0xFFFE
)

// wavFormat is the fmt chunk of a WAV file
type wavFormat struct {
	code       uint16
	channels   int
	rate       int
	blockAlign int
	bits       int
}

func (f wavFormat) check() error {
	if f.channels < 1 || f.channels > 8 {
		return fmt.Errorf("WAV file has %d channels, 1 to 8 are supported", f.channels)
	}
	if f.rate < 8000 || f.rate > 192000 {
		return fmt.Errorf("WAV sample rate %d Hz is not supported", f.rate)
	}
	switch {
	case f.code == wavFormatPCM && (f.bits == 8 || f.bits == 16 || f.bits == 24 || f.bits == 32):
	case f.code == wavFormatFloat && (f.bits == 32 || f.bits == 64):
	default:
		return fmt.Errorf("WAV encoding %d with %d bit samples is not supported (use PCM or float)", f.code, f.bits)
	}
	if f.blockAlign != f.channels*f.bits/8 {
		return fmt.Errorf("WAV block size %d does not match %d channels of %d bits", f.blockAlign, f.channels, f.bits)
	}
	return nil
}

// parseWAVFormat reads the fields of a fmt chunk
func parseWAVFormat(b []byte) wavFormat {
	f := wavFormat{
		code:       binary.LittleEndian.Uint16(b[0:2]),
		channels:   int(binary.LittleEndian.Uint16(b[2:4])),
		rate:       int(binary.LittleEndian.Uint32(b[4:8])),
		blockAlign: int(binary.LittleEndian.Uint16(b[12:14])),
		bits:       int(binary.LittleEndian.Uint16(b[14:16])),
	}
	//WAVE_FORMAT_EXTENSIBLE keeps the real code in its sub format GUID
	if f.code == wavFormatExtensible && len(b) >= 26 {
		f.code = binary.LittleEndian.Uint16(b[24:26])
	}
	return f
}

var errNotWAV = errors.New("not a WAV file")

func decodeWAV(r io.Reader) (*source, error) {
	br := bufio.NewReader(r)
	var hdr [12]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return nil, errNotWAV
	}
	if string(hdr[0:4]) != "RIFF" || string(hdr[8:12]) != "WAVE" {
		return nil, errNotWAV
	}

	var format *wavFormat
	for {
		var ch [8]byte
		if _, err := io.ReadFull(br, ch[:]); err != nil {
			return nil, errors.New("WAV file has no sound data")
		}
		id := string(ch[0:4])
		size := int64(binary.LittleEndian.Uint32(ch[4:8]))
		switch id {
		case "fmt ":
			if size < 16 || size > 1024 {
				return nil, errors.New("WAV format chunk is damaged")
			}
			buf := make([]byte, size+size%2)
			if _, err := io.ReadFull(br, buf); err != nil {
				return nil, errors.New("WAV format chunk is damaged")
			}
			f := parseWAVFormat(buf[:size])
			if err := f.check(); err != nil {
				return nil, err
			}
			format = &f
		case "data":
			if format == nil {
				return nil, errors.New("WAV file has sound data before its format")
			}
			src := &wavSource{r: io.LimitReader(br, size), f: *format, buf: make([]byte, format.blockAlign)}
			return &source{
				pcm:      newResampler(src, format.rate),
				duration: durationOf(size/int64(format.blockAlign), format.rate),
			}, nil
		default:
			//LIST, fact, cue and the rest; chunks are padded to even sizes
			if _, err := io.CopyN(io.Discard, br, size+size%2); err != nil {
				return nil, errors.New("WAV file has no sound data")
			}
		}
	}
}

// wavSource reads the frames of a WAV data chunk
type wavSource struct {
	r   io.Reader
	f   wavFormat
	buf []byte
}

func (w *wavSource) frame() (int16, int16, error) {
	if _, err := io.ReadFull(w.r, w.buf); err != nil {
		if err == io.ErrUnexpectedEOF {
			//A cut off last frame ends the sound
			return 0, 0, io.EOF
		}
		return 0, 0, err
	}
	l := w.sample(0)
	if w.f.channels == 1 {
		return l, l, nil
	}
	//Beyond stereo, the first two channels are front left and right
	return l, w.sample(1), nil
}

// sample decodes channel ch of the frame in buf to 16 bits
func (w *wavSource) sample(ch int) int16 {
	size := w.f.bits / 8
	b := w.buf[ch*size : (ch+1)*size]
	if w.f.code == wavFormatFloat {
		if size == 4 {
			return toInt16(float64(math.Float32frombits(binary.LittleEndian.Uint32(b))))
		}
		return toInt16(math.Float64frombits(binary.LittleEndian.Uint64(b)))
	}
	switch size {
	case 1:
		//8 bit WAV is unsigned
		return int16(int(b[0])-128) << 8
	case 2:
		return int16(binary.LittleEndian.Uint16(b))
	default:
		//24 and 32 bit: keep the top 16 bits
		return int16(uint16(b[size-2]) | uint16(b[size-1])<<8)
	}
}

/*
	MP3
*/

func decodeMP3(r io.ReadSeeker) (*source, error) {
	d, err := mp3.NewDecoder(r)
	if err != nil {
		return nil, fmt.Errorf("not an MP3 file: %w", err)
	}
	rate := d.SampleRate()
	if rate <= 0 {
		return nil, errors.New("MP3 file has no sample rate")
	}
	//go-mp3 decodes to 16 bit stereo; Length is in bytes
	frames := d.Length() / 4
	if frames < 0 {
		frames = 0
	}
	return &source{
		pcm:      newResampler(&pcm16Source{r: bufio.NewReader(d)}, rate),
		duration: durationOf(frames, rate),
	}, nil
}

// pcm16Source reads 16 bit little endian stereo frames
type pcm16Source struct {
	r   io.Reader
	buf [4]byte
}

func (p *pcm16Source) frame() (int16, int16, error) {
	if _, err := io.ReadFull(p.r, p.buf[:]); err != nil {
		if err == io.ErrUnexpectedEOF {
			return 0, 0, io.EOF
		}
		return 0, 0, err
	}
	return int16(binary.LittleEndian.Uint16(p.buf[0:2])), int16(binary.LittleEndian.Uint16(p.buf[2:4])), nil
}

/*
	Resampling to SampleRate
*/

// newResampler turns frames at rate into sound card PCM at SampleRate
func newResampler(src frameSource, rate int) io.Reader {
	if rate == SampleRate {
		return &frameReader{src: src}
	}
	return &resampler{src: src, step: float64(rate) / SampleRate}
}

// frameReader passes frames through when no resampling is needed
type frameReader struct {
	src frameSource
}

func (f *frameReader) Read(b []byte) (int, error) {
	if len(b) < bytesPerFrame {
		return 0, io.ErrShortBuffer
	}
	n := 0
	for n+bytesPerFrame <= len(b) {
		l, r, err := f.src.frame()
		if err != nil {
			if n > 0 && err == io.EOF {
				return n, nil
			}
			return n, err
		}
		putStereo(b[n:], l, r)
		n += bytesPerFrame
	}
	return n, nil
}

// resampler interpolates linearly between source frames. Linear
// interpolation is plenty for alert sounds and costs almost nothing.
type resampler struct {
	src     frameSource
	step    float64 //source frames per output frame
	pos     float64 //position between a and b, from 0 to 1
	a, b    [2]int16
	started bool
	last    bool //b repeats a: the source has ended
	done    bool
}

func (r *resampler) load() error {
	l, rr, err := r.src.frame()
	if err == io.EOF {
		r.last = true
		r.b = r.a
		return nil
	}
	if err != nil {
		return err
	}
	r.b = [2]int16{l, rr}
	return nil
}

func (r *resampler) Read(p []byte) (int, error) {
	if len(p) < bytesPerFrame {
		return 0, io.ErrShortBuffer
	}
	if !r.started {
		r.started = true
		l, rr, err := r.src.frame()
		if err != nil {
			r.done = true
			return 0, err
		}
		r.a = [2]int16{l, rr}
		if err := r.load(); err != nil {
			r.done = true
			return 0, err
		}
	}
	n := 0
	for n+bytesPerFrame <= len(p) && !r.done {
		for r.pos >= 1 {
			if r.last {
				r.done = true
				break
			}
			r.a = r.b
			r.pos--
			if err := r.load(); err != nil {
				r.done = true
				return n, err
			}
		}
		if r.done {
			break
		}
		l := float64(r.a[0]) + (float64(r.b[0])-float64(r.a[0]))*r.pos
		rr := float64(r.a[1]) + (float64(r.b[1])-float64(r.a[1]))*r.pos
		putStereo(p[n:], int16(math.Round(l)), int16(math.Round(rr)))
		n += bytesPerFrame
		r.pos += r.step
	}
	if n == 0 {
		return 0, io.EOF
	}
	return n, nil
}
