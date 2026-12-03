package audio

import (
	"fmt"
	"io"
	"math"
	"sort"
	"time"
)

// Note is one tone of a pattern. Freq 0 is a rest. A note with To set slides
// from Freq to To over its duration, as a siren does.
type Note struct {
	Freq     float64
	To       float64
	Duration time.Duration
}

// Waveform is the shape of a synthesized tone
type Waveform string

const (
	// Sine is soft and round
	Sine Waveform = "sine"
	// Square is harsh and carries far, like a buzzer
	Square Waveform = "square"
	// Triangle sits between the two
	Triangle Waveform = "triangle"
	// Sawtooth is bright, good for a siren
	Sawtooth Waveform = "sawtooth"
)

// ParseWaveform accepts "" (sine) and the four waveform names
func ParseWaveform(s string) (Waveform, error) {
	switch Waveform(s) {
	case "":
		return Sine, nil
	case Sine, Square, Triangle, Sawtooth:
		return Waveform(s), nil
	}
	return "", fmt.Errorf("unknown waveform %q (use sine, square, triangle or sawtooth)", s)
}

// gain evens out the loudness of the waveforms: a square wave at full scale
// is far louder than a sine
func (w Waveform) gain() float64 {
	switch w {
	case Square:
		return 0.45
	case Sawtooth:
		return 0.55
	}
	return 0.9
}

// at returns the waveform at phase p, from 0 to 1, as a value from -1 to 1
func (w Waveform) at(p float64) float64 {
	switch w {
	case Square:
		if p < 0.5 {
			return 1
		}
		return -1
	case Triangle:
		return 1 - 4*math.Abs(p-0.5)
	case Sawtooth:
		return 2*p - 1
	}
	return math.Sin(2 * math.Pi * p)
}

// validFrequency is a tone the outputs can play
func validFrequency(f float64) bool {
	return !math.IsNaN(f) && f >= MinFrequency && f <= MaxFrequency
}

// PatternDuration checks a pattern and returns how long it plays once
func PatternDuration(notes []Note) (time.Duration, error) {
	if len(notes) == 0 {
		return 0, fmt.Errorf("the pattern has no notes")
	}
	if len(notes) > MaxNotes {
		return 0, fmt.Errorf("the pattern has %d notes, more than %d", len(notes), MaxNotes)
	}
	var total time.Duration
	for i, n := range notes {
		if n.Duration < time.Millisecond || n.Duration > MaxNoteDuration {
			return 0, fmt.Errorf("note %d: duration must be between 1 ms and %s, got %s", i+1, MaxNoteDuration, n.Duration)
		}
		if n.Freq != 0 && !validFrequency(n.Freq) {
			return 0, fmt.Errorf("note %d: frequency must be 0 (a rest) or between %v and %v Hz, got %v", i+1, MinFrequency, MaxFrequency, n.Freq)
		}
		if n.To != 0 {
			if n.Freq == 0 {
				return 0, fmt.Errorf("note %d: a rest cannot slide", i+1)
			}
			if !validFrequency(n.To) {
				return 0, fmt.Errorf("note %d: slide target must be between %v and %v Hz, got %v", i+1, MinFrequency, MaxFrequency, n.To)
			}
		}
		total += n.Duration
	}
	return total, nil
}

// framesOf a duration at SampleRate, at least one
func framesOf(d time.Duration) int {
	n := int(d.Seconds()*SampleRate + 0.5)
	if n < 1 {
		return 1
	}
	return n
}

// rampFrames is the fade in and out of every note (5 ms), so notes start and
// end without a click
const rampFrames = SampleRate / 200

// toneReader synthesizes a pattern as sound card PCM while it is read, so a
// long sound costs no memory
type toneReader struct {
	notes  []Note
	wave   Waveform
	passes int //passes left, the current one included

	idx    int //current note
	frame  int //frame within the current note
	frames int //frames of the current note
	phase  float64
}

func newToneReader(notes []Note, wave Waveform, repeat int) *toneReader {
	t := &toneReader{notes: notes, wave: wave, passes: repeat}
	if len(notes) > 0 && repeat > 0 {
		t.frames = framesOf(notes[0].Duration)
	}
	return t
}

// next moves to the frame to synthesize; false at the end of the sound
func (t *toneReader) next() bool {
	for t.frame >= t.frames {
		if t.passes == 0 || len(t.notes) == 0 {
			return false
		}
		t.idx++
		if t.idx >= len(t.notes) {
			t.passes--
			if t.passes == 0 {
				t.frames = 0
				return false
			}
			t.idx = 0
		}
		t.frame = 0
		t.frames = framesOf(t.notes[t.idx].Duration)
		t.phase = 0
	}
	return t.passes > 0
}

// sample synthesizes the current frame, from -1 to 1, and steps past it
func (t *toneReader) sample() float64 {
	n := t.notes[t.idx]
	pos := t.frame
	t.frame++
	if n.Freq == 0 {
		return 0
	}
	freq := n.Freq
	if n.To != 0 {
		freq += (n.To - n.Freq) * float64(pos) / float64(t.frames)
	}
	v := t.wave.at(t.phase) * t.wave.gain()
	t.phase += freq / SampleRate
	t.phase -= math.Floor(t.phase)

	ramp := rampFrames
	if q := t.frames / 4; q < ramp {
		ramp = q
	}
	if ramp > 0 {
		if pos < ramp {
			v *= float64(pos) / float64(ramp)
		} else if left := t.frames - 1 - pos; left < ramp {
			v *= float64(left) / float64(ramp)
		}
	}
	return v
}

func (t *toneReader) Read(b []byte) (int, error) {
	if len(b) < bytesPerFrame {
		return 0, io.ErrShortBuffer
	}
	n := 0
	for n+bytesPerFrame <= len(b) {
		if !t.next() {
			if n == 0 {
				return 0, io.EOF
			}
			break
		}
		putFrame(b[n:], toInt16(t.sample()))
		n += bytesPerFrame
	}
	return n, nil
}

// toInt16 scales -1..1 to a 16 bit sample, clipping outside it
func toInt16(v float64) int16 {
	v *= 32767
	if v > 32767 {
		return 32767
	}
	if v < -32768 {
		return -32768
	}
	return int16(math.Round(v))
}

// putFrame writes one stereo frame with s on both channels
func putFrame(b []byte, s int16) {
	putStereo(b, s, s)
}

// putStereo writes one little endian stereo frame
func putStereo(b []byte, l, r int16) {
	b[0] = byte(uint16(l))
	b[1] = byte(uint16(l) >> 8)
	b[2] = byte(uint16(r))
	b[3] = byte(uint16(r) >> 8)
}

// Preset is a ready made alert sound
type Preset struct {
	Notes []Note
	Wave  Waveform
}

func ms(n int) time.Duration {
	return time.Duration(n) * time.Millisecond
}

// repeatNotes returns notes n times in a row
func repeatNotes(notes []Note, n int) []Note {
	out := make([]Note, 0, len(notes)*n)
	for i := 0; i < n; i++ {
		out = append(out, notes...)
	}
	return out
}

var presets = map[string]Preset{
	//One short buzz
	"beep": {Wave: Square, Notes: []Note{{Freq: 1000, Duration: ms(200)}}},
	//A doorbell: something finished
	"chime": {Wave: Sine, Notes: []Note{{Freq: 1568, Duration: ms(150)}, {Freq: 1175, Duration: ms(450)}}},
	//Rising C major arpeggio
	"success": {Wave: Sine, Notes: []Note{{Freq: 1047, Duration: ms(120)}, {Freq: 1319, Duration: ms(120)}, {Freq: 1568, Duration: ms(240)}}},
	//Two falling low tones
	"error": {Wave: Square, Notes: []Note{{Freq: 440, Duration: ms(200)}, {Duration: ms(80)}, {Freq: 330, Duration: ms(350)}}},
	//Three beeps and a pause: look at me when you can
	"warning": {Wave: Square, Notes: repeatNotes([]Note{{Freq: 880, Duration: ms(180)}, {Duration: ms(120)}}, 3)},
	//Two tone alarm, as fire alarms use
	"alarm": {Wave: Square, Notes: repeatNotes([]Note{{Freq: 1000, Duration: ms(250)}, {Freq: 750, Duration: ms(250)}}, 4)},
	//Rising and falling siren
	"siren": {Wave: Sawtooth, Notes: repeatNotes([]Note{{Freq: 600, To: 1400, Duration: ms(700)}, {Freq: 1400, To: 600, Duration: ms(700)}}, 2)},
	//Rapid high pips: act now
	"critical": {Wave: Square, Notes: append(repeatNotes([]Note{{Freq: 2000, Duration: ms(100)}, {Duration: ms(60)}}, 6), Note{Duration: ms(400)})},
}

// PresetNames lists the presets, sorted
func PresetNames() []string {
	names := make([]string, 0, len(presets))
	for name := range presets {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// LookupPreset returns a preset by name
func LookupPreset(name string) (Preset, error) {
	p, ok := presets[name]
	if !ok {
		return Preset{}, fmt.Errorf("unknown sound %q (use one of %v)", name, PresetNames())
	}
	return p, nil
}
