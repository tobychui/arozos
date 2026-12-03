package audio

import (
	"io"
	"math"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestParseWaveform(t *testing.T) {
	cases := []struct {
		in      string
		want    Waveform
		wantErr bool
	}{
		{"", Sine, false},
		{"sine", Sine, false},
		{"square", Square, false},
		{"triangle", Triangle, false},
		{"sawtooth", Sawtooth, false},
		{"noise", "", true},
	}
	for _, c := range cases {
		got, err := ParseWaveform(c.in)
		if (err != nil) != c.wantErr || got != c.want {
			t.Errorf("ParseWaveform(%q) = %q, %v; want %q, error %v", c.in, got, err, c.want, c.wantErr)
		}
	}
}

func TestWaveformShapes(t *testing.T) {
	cases := []struct {
		wave  Waveform
		phase float64
		want  float64
	}{
		{Sine, 0.25, 1},
		{Sine, 0.75, -1},
		{Square, 0.1, 1},
		{Square, 0.6, -1},
		{Triangle, 0, -1},
		{Triangle, 0.5, 1},
		{Sawtooth, 0, -1},
		{Sawtooth, 0.75, 0.5},
	}
	for _, c := range cases {
		if got := c.wave.at(c.phase); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s.at(%v) = %v, want %v", c.wave, c.phase, got, c.want)
		}
	}
}

func TestPatternDuration(t *testing.T) {
	tooMany := make([]Note, MaxNotes+1)
	for i := range tooMany {
		tooMany[i] = Note{Freq: 440, Duration: ms(1)}
	}
	cases := []struct {
		name    string
		notes   []Note
		want    time.Duration
		wantErr string
	}{
		{"tones and a rest", []Note{{Freq: 440, Duration: ms(100)}, {Duration: ms(50)}, {Freq: 600, To: 900, Duration: ms(200)}}, ms(350), ""},
		{"empty", nil, 0, "no notes"},
		{"too many", tooMany, 0, "more than"},
		{"zero duration", []Note{{Freq: 440}}, 0, "duration"},
		{"too long note", []Note{{Freq: 440, Duration: MaxNoteDuration + time.Millisecond}}, 0, "duration"},
		{"too low", []Note{{Freq: 5, Duration: ms(10)}}, 0, "frequency"},
		{"too high", []Note{{Freq: 30000, Duration: ms(10)}}, 0, "frequency"},
		{"not a number", []Note{{Freq: math.NaN(), Duration: ms(10)}}, 0, "frequency"},
		{"sliding rest", []Note{{To: 440, Duration: ms(10)}}, 0, "rest cannot slide"},
		{"slide out of range", []Note{{Freq: 440, To: 50000, Duration: ms(10)}}, 0, "slide target"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := PatternDuration(c.notes)
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("error = %v, want one containing %q", err, c.wantErr)
				}
				return
			}
			if err != nil || got != c.want {
				t.Errorf("PatternDuration = %s, %v; want %s", got, err, c.want)
			}
		})
	}
}

// samples reads a tone pattern into mono samples (both channels are equal)
func samples(t *testing.T, notes []Note, wave Waveform, repeat int) []int16 {
	t.Helper()
	frames := readFrames(t, newToneReader(notes, wave, repeat))
	out := make([]int16, len(frames))
	for i, f := range frames {
		if f[0] != f[1] {
			t.Fatalf("frame %d has different channels: %v", i, f)
		}
		out[i] = f[0]
	}
	return out
}

func TestToneReaderLength(t *testing.T) {
	cases := []struct {
		name   string
		notes  []Note
		repeat int
		want   int
	}{
		{"one note", []Note{{Freq: 440, Duration: ms(100)}}, 1, framesOf(ms(100))},
		{"note and rest twice", []Note{{Freq: 440, Duration: ms(100)}, {Duration: ms(50)}}, 2, 2 * (framesOf(ms(100)) + framesOf(ms(50)))},
		{"no repeat", []Note{{Freq: 440, Duration: ms(100)}}, 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := len(samples(t, c.notes, Sine, c.repeat)); got != c.want {
				t.Errorf("got %d frames, want %d", got, c.want)
			}
		})
	}
}

func TestToneReaderShape(t *testing.T) {
	note := framesOf(ms(100))
	s := samples(t, []Note{{Freq: 1000, Duration: ms(100)}, {Duration: ms(20)}}, Square, 1)

	//Notes fade in and out, so they start and end at silence
	if s[0] != 0 || s[note-1] != 0 {
		t.Errorf("the note starts at %d and ends at %d, want both 0", s[0], s[note-1])
	}
	//The rest is silent
	for i := note; i < len(s); i++ {
		if s[i] != 0 {
			t.Fatalf("rest frame %d = %d, want 0", i-note, s[i])
		}
	}
	//Past the fade, a square wave sits at its gain
	peak := int16(math.Round(Square.gain() * 32767))
	mid := s[note/2-20 : note/2+20]
	sawHigh, sawLow := false, false
	for _, v := range mid {
		switch v {
		case peak:
			sawHigh = true
		case -peak:
			sawLow = true
		default:
			t.Fatalf("square wave sample %d, want ±%d", v, peak)
		}
	}
	if !sawHigh || !sawLow {
		t.Error("the square wave did not swing both ways")
	}
}

// A 1 kHz sine changes sign about 2000 times a second
func TestToneReaderFrequency(t *testing.T) {
	s := samples(t, []Note{{Freq: 1000, Duration: time.Second}}, Sine, 1)
	crossings := 0
	for i := 1; i < len(s); i++ {
		if (s[i-1] < 0) != (s[i] < 0) {
			crossings++
		}
	}
	if crossings < 1990 || crossings > 2010 {
		t.Errorf("%d sign changes, want about 2000", crossings)
	}
}

func TestToneReaderShortBuffer(t *testing.T) {
	r := newToneReader([]Note{{Freq: 440, Duration: ms(10)}}, Sine, 1)
	if _, err := r.Read(make([]byte, 3)); err != io.ErrShortBuffer {
		t.Errorf("Read of 3 bytes: error = %v, want io.ErrShortBuffer", err)
	}
}

func TestToInt16Clips(t *testing.T) {
	cases := []struct {
		in   float64
		want int16
	}{
		{0, 0},
		{1, 32767},
		{-1, -32767},
		{2, 32767},
		{-2, -32768},
	}
	for _, c := range cases {
		if got := toInt16(c.in); got != c.want {
			t.Errorf("toInt16(%v) = %d, want %d", c.in, got, c.want)
		}
	}
}

func TestPresets(t *testing.T) {
	names := PresetNames()
	if !sort.StringsAreSorted(names) {
		t.Errorf("PresetNames() = %v, not sorted", names)
	}
	for _, want := range []string{"alarm", "beep", "siren", "warning"} {
		if _, err := LookupPreset(want); err != nil {
			t.Errorf("LookupPreset(%q): %v", want, err)
		}
	}
	for _, name := range names {
		p, _ := LookupPreset(name)
		d, err := PatternDuration(p.Notes)
		if err != nil {
			t.Errorf("preset %s: %v", name, err)
			continue
		}
		if d > 10*time.Second {
			t.Errorf("preset %s plays %s, longer than an alert should", name, d)
		}
		if _, err := ParseWaveform(string(p.Wave)); err != nil || p.Wave == "" {
			t.Errorf("preset %s has waveform %q", name, p.Wave)
		}
	}
	if _, err := LookupPreset("fanfare"); err == nil || !strings.Contains(err.Error(), "alarm") {
		t.Errorf("LookupPreset(fanfare) error = %v, want one listing the presets", err)
	}
}
