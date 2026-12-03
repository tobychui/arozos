package audio

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCard records what it is asked to play. With block set it plays until
// its context ends, like a long sound.
type fakeCard struct {
	mu      sync.Mutex
	plays   int
	bytes   int
	volume  float64
	block   bool
	started chan struct{}
}

func (c *fakeCard) Play(ctx context.Context, pcm io.Reader, volume float64) error {
	c.mu.Lock()
	c.plays++
	c.volume = volume
	c.mu.Unlock()
	if c.started != nil {
		c.started <- struct{}{}
	}
	if c.block {
		<-ctx.Done()
		return ctx.Err()
	}
	n, err := io.Copy(io.Discard, pcm)
	c.mu.Lock()
	c.bytes += int(n)
	c.mu.Unlock()
	return err
}

// fakeSpeaker records its tones without waiting for them
type fakeSpeaker struct {
	mu     sync.Mutex
	tones  []float64
	total  time.Duration
	closed bool
}

func (s *fakeSpeaker) Tone(ctx context.Context, freq float64, d time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tones = append(s.tones, freq)
	s.total += d
	return ctx.Err()
}

func (s *fakeSpeaker) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	return nil
}

// outputs builds a Player over fakes; a nil fake is an output that fails
func outputs(card *fakeCard, speaker *fakeSpeaker) (*Player, *int) {
	opened := 0
	openCard := func() (Card, error) {
		opened++
		if card == nil {
			return nil, errors.New("no device")
		}
		return card, nil
	}
	openSpeaker := func() (Speaker, error) {
		if speaker == nil {
			return nil, errors.New("no pcspkr")
		}
		return speaker, nil
	}
	return NewPlayer(openCard, openSpeaker), &opened
}

func TestParseOutput(t *testing.T) {
	cases := []struct {
		in      string
		want    Output
		wantErr bool
	}{
		{"", OutputAuto, false},
		{"auto", OutputAuto, false},
		{"card", OutputCard, false},
		{"pcspeaker", OutputPCSpeaker, false},
		{"hdmi", "", true},
	}
	for _, c := range cases {
		got, err := ParseOutput(c.in)
		if (err != nil) != c.wantErr || got != c.want {
			t.Errorf("ParseOutput(%q) = %q, %v; want %q, error %v", c.in, got, err, c.want, c.wantErr)
		}
	}
}

func TestOptionsNormalize(t *testing.T) {
	cases := []struct {
		name    string
		in      Options
		want    Options
		wantErr string
	}{
		{"defaults", Options{}, Options{Volume: DefaultVolume, Repeat: 1, Wave: Sine, Output: OutputAuto}, ""},
		{"kept", Options{Volume: 0.3, Repeat: 5, Wave: Square, Output: OutputCard}, Options{Volume: 0.3, Repeat: 5, Wave: Square, Output: OutputCard}, ""},
		{"volume above 1", Options{Volume: 1.5}, Options{}, "volume"},
		{"negative volume", Options{Volume: -0.1}, Options{}, "volume"},
		{"repeat above limit", Options{Repeat: MaxRepeat + 1}, Options{}, "repeat"},
		{"negative repeat", Options{Repeat: -1}, Options{}, "repeat"},
		{"unknown wave", Options{Wave: "noise"}, Options{}, "waveform"},
		{"unknown output", Options{Output: "usb"}, Options{}, "output"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := c.in.normalize()
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("error = %v, want one about %s", err, c.wantErr)
				}
				return
			}
			if err != nil || got != c.want {
				t.Errorf("normalize = %+v, %v; want %+v", got, err, c.want)
			}
		})
	}
}

func TestPlayNotesUsesCard(t *testing.T) {
	card := &fakeCard{}
	p, _ := outputs(card, &fakeSpeaker{})
	notes := []Note{{Freq: 440, Duration: ms(100)}, {Duration: ms(50)}}
	pb, err := p.PlayNotes(notes, Options{Volume: 0.5, Repeat: 2})
	if err != nil {
		t.Fatalf("PlayNotes: %v", err)
	}
	if err := pb.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if pb.Output() != OutputCard {
		t.Errorf("output = %q, want card", pb.Output())
	}
	want := (framesOf(ms(100)) + framesOf(ms(50))) * 2 * bytesPerFrame
	if card.bytes != want || card.volume != 0.5 {
		t.Errorf("card got %d bytes at volume %v, want %d at 0.5", card.bytes, card.volume, want)
	}
}

func TestPlayNotesFallsBackToSpeaker(t *testing.T) {
	speaker := &fakeSpeaker{}
	p, _ := outputs(nil, speaker)
	notes := []Note{{Freq: 880, Duration: ms(100)}, {Duration: ms(40)}, {Freq: 500, To: 1000, Duration: ms(100)}}
	pb, err := p.PlayNotes(notes, Options{})
	if err != nil {
		t.Fatalf("PlayNotes: %v", err)
	}
	if err := pb.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if pb.Output() != OutputPCSpeaker {
		t.Errorf("output = %q, want pcspeaker", pb.Output())
	}
	//880, the rest, then the slide in 20 ms steps from 500 upwards
	steps := int(ms(100) / slideStep)
	if len(speaker.tones) != 2+steps {
		t.Fatalf("speaker got %d tones, want %d: %v", len(speaker.tones), 2+steps, speaker.tones)
	}
	if speaker.tones[0] != 880 || speaker.tones[1] != 0 || speaker.tones[2] != 500 || speaker.tones[len(speaker.tones)-1] <= 500 {
		t.Errorf("tones = %v, want 880, 0, then rising from 500", speaker.tones)
	}
	if speaker.total != ms(240) {
		t.Errorf("speaker played %s, want 240ms", speaker.total)
	}
	if !speaker.closed {
		t.Error("the speaker was not closed after the sound")
	}
}

func TestPlayNotesOutputChoice(t *testing.T) {
	notes := []Note{{Freq: 440, Duration: ms(10)}}
	cases := []struct {
		name       string
		card       *fakeCard
		speaker    *fakeSpeaker
		output     Output
		wantOutput Output
		wantErr    error
	}{
		{"auto prefers the card", &fakeCard{}, &fakeSpeaker{}, OutputAuto, OutputCard, nil},
		{"pcspeaker asked for", &fakeCard{}, &fakeSpeaker{}, OutputPCSpeaker, OutputPCSpeaker, nil},
		{"card asked for but missing", nil, &fakeSpeaker{}, OutputCard, "", errors.New("sound card")},
		{"nothing works", nil, nil, OutputAuto, "", ErrNoOutput},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, _ := outputs(c.card, c.speaker)
			pb, err := p.PlayNotes(notes, Options{Output: c.output})
			if c.wantErr != nil {
				if err == nil || !strings.Contains(err.Error(), c.wantErr.Error()) {
					t.Fatalf("error = %v, want %v", err, c.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("PlayNotes: %v", err)
			}
			pb.Wait()
			if pb.Output() != c.wantOutput {
				t.Errorf("output = %q, want %q", pb.Output(), c.wantOutput)
			}
		})
	}
}

func TestPlayNotesRefusesTooLong(t *testing.T) {
	p, _ := outputs(&fakeCard{}, nil)
	notes := []Note{{Freq: 440, Duration: MaxNoteDuration}}
	_, err := p.PlayNotes(notes, Options{Repeat: MaxRepeat})
	if err == nil || !strings.Contains(err.Error(), "longer than") {
		t.Errorf("error = %v, want a too long error", err)
	}
}

func TestStopAndBusy(t *testing.T) {
	card := &fakeCard{block: true, started: make(chan struct{}, MaxConcurrent)}
	p, _ := outputs(card, nil)
	notes := []Note{{Freq: 440, Duration: ms(500)}}
	var list []*Playback
	for i := 0; i < MaxConcurrent; i++ {
		pb, err := p.PlayNotes(notes, Options{})
		if err != nil {
			t.Fatalf("sound %d: %v", i+1, err)
		}
		<-card.started
		list = append(list, pb)
	}
	if _, err := p.PlayNotes(notes, Options{}); !errors.Is(err, ErrBusy) {
		t.Errorf("one sound too many: error = %v, want ErrBusy", err)
	}
	if st := p.Status(); st.Playing != MaxConcurrent {
		t.Errorf("Status().Playing = %d, want %d", st.Playing, MaxConcurrent)
	}
	if n := p.Stop(); n != MaxConcurrent {
		t.Errorf("Stop() = %d, want %d", n, MaxConcurrent)
	}
	for _, pb := range list {
		if err := pb.Wait(); !errors.Is(err, ErrStopped) {
			t.Errorf("Wait after Stop = %v, want ErrStopped", err)
		}
	}
	if st := p.Status(); st.Playing != 0 {
		t.Errorf("Status().Playing after Stop = %d, want 0", st.Playing)
	}
}

// oto can open the sound card only once, so a failure is final
func TestSoundCardOpenedOnce(t *testing.T) {
	p, opened := outputs(nil, &fakeSpeaker{})
	notes := []Note{{Freq: 440, Duration: ms(10)}}
	for i := 0; i < 3; i++ {
		pb, err := p.PlayNotes(notes, Options{})
		if err != nil {
			t.Fatalf("PlayNotes: %v", err)
		}
		pb.Wait()
	}
	p.Status()
	if *opened != 1 {
		t.Errorf("the sound card was opened %d times, want 1", *opened)
	}
}

func TestStatus(t *testing.T) {
	cases := []struct {
		name    string
		card    *fakeCard
		speaker *fakeSpeaker
		want    Status
	}{
		{"both", &fakeCard{}, &fakeSpeaker{}, Status{SoundCard: true, PCSpeaker: true}},
		{"card only", &fakeCard{}, nil, Status{SoundCard: true, SpeakerError: "no pcspkr"}},
		{"none", nil, nil, Status{CardError: "no device", SpeakerError: "no pcspkr"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, _ := outputs(c.card, c.speaker)
			if got := p.Status(); got != c.want {
				t.Errorf("Status() = %+v, want %+v", got, c.want)
			}
			if got, want := p.Available(), c.want.SoundCard || c.want.PCSpeaker; got != want {
				t.Errorf("Available() = %v, want %v", got, want)
			}
		})
	}
}

// nopCloser makes a bytes.Reader an io.ReadSeekCloser
type nopCloser struct{ *bytes.Reader }

func (nopCloser) Close() error { return nil }

func opener(data []byte) func() (io.ReadSeekCloser, error) {
	return func() (io.ReadSeekCloser, error) {
		return nopCloser{bytes.NewReader(data)}, nil
	}
}

func TestPlayFile(t *testing.T) {
	wav := makeWAV(t, wavFormatPCM, 1, SampleRate, 16, 441, 0)
	cases := []struct {
		name      string
		file      string
		data      []byte
		opts      Options
		card      *fakeCard
		wantBytes int
		wantErr   string
	}{
		{"wav once", "alarm.wav", wav, Options{}, &fakeCard{}, 441 * bytesPerFrame, ""},
		{"wav twice", "alarm.WAV", wav, Options{Repeat: 2}, &fakeCard{}, 2 * 441 * bytesPerFrame, ""},
		{"pc speaker", "alarm.wav", wav, Options{Output: OutputPCSpeaker}, &fakeCard{}, 0, "only plays tones"},
		{"no sound card", "alarm.wav", wav, Options{}, nil, 0, "sound card"},
		{"unsupported type", "alarm.flac", wav, Options{}, &fakeCard{}, 0, "use WAV or MP3"},
		{"broken wav", "alarm.wav", []byte("RIFF....WAVEjunk"), Options{}, &fakeCard{}, 0, "WAV"},
		{"too long", "alarm.wav", makeWAV(t, wavFormatPCM, 1, 8000, 8, 8000*60, 0), Options{Repeat: 6}, &fakeCard{}, 0, "longer than"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p, _ := outputs(c.card, &fakeSpeaker{})
			pb, err := p.PlayFile(c.file, opener(c.data), c.opts)
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("error = %v, want one containing %q", err, c.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("PlayFile: %v", err)
			}
			if err := pb.Wait(); err != nil {
				t.Fatalf("Wait: %v", err)
			}
			if c.card.bytes != c.wantBytes {
				t.Errorf("card got %d bytes, want %d", c.card.bytes, c.wantBytes)
			}
		})
	}
}
