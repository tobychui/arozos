// Package audio plays sounds on the machine ArozOS runs on, so a script can
// sound a physical alarm when a disk reports SMART errors or a RAID array
// degrades.
//
// Sound goes to the sound card through oto, which needs no CGO on any
// platform: PulseAudio (or ALSA, loaded at run time) on Linux, Core Audio on
// macOS and WASAPI on Windows. On Linux a tone falls back to the PC speaker
// when there is no sound card, which is what most rack servers have.
//
// Tones are synthesized while they play, so a long pattern costs no memory;
// files (WAV and MP3) are decoded and resampled while they play as well.
package audio

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"sync"
	"time"
)

const (
	// SampleRate is the rate of everything sent to the sound card
	SampleRate = 44100
	// channelCount is always stereo; mono sources are duplicated
	channelCount = 2
	// bytesPerFrame of the sound card stream: two signed 16 bit samples
	bytesPerFrame = channelCount * 2

	// MinFrequency and MaxFrequency bound a tone, in Hz
	MinFrequency = 20.0
	MaxFrequency = 20000.0
	// MaxNoteDuration is the longest single note
	MaxNoteDuration = 10 * time.Second
	// MaxNotes is the longest pattern
	MaxNotes = 256
	// MaxRepeat is how often one call may repeat its sound
	MaxRepeat = 100
	// MaxPlayDuration is the longest one call may play, repeats included
	MaxPlayDuration = 5 * time.Minute
	// MaxConcurrent sounds may play at the same time
	MaxConcurrent = 4
	// MaxFileSize of a sound file
	MaxFileSize = 64 << 20

	// DefaultVolume when the caller gives none
	DefaultVolume = 0.8

	// cardStartTimeout bounds how long the sound card may take to start
	cardStartTimeout = 10 * time.Second
)

var (
	// ErrNoOutput is returned when neither a sound card nor a PC speaker works
	ErrNoOutput = errors.New("no audio output on this server")
	// ErrBusy is returned when MaxConcurrent sounds are already playing
	ErrBusy = fmt.Errorf("%d sounds are already playing", MaxConcurrent)
	// ErrStopped is what Wait returns for a sound that Stop ended
	ErrStopped = errors.New("playback stopped")
	// ErrToneOnly is returned for a file sent to the PC speaker
	ErrToneOnly = errors.New("the PC speaker only plays tones, not files")
)

// Output picks where a sound plays
type Output string

const (
	// OutputAuto uses the sound card, or the PC speaker when there is none
	OutputAuto Output = "auto"
	// OutputCard only uses the sound card
	OutputCard Output = "card"
	// OutputPCSpeaker only uses the PC speaker (Linux)
	OutputPCSpeaker Output = "pcspeaker"
)

// ParseOutput accepts "", "auto", "card" and "pcspeaker"
func ParseOutput(s string) (Output, error) {
	switch Output(s) {
	case "", OutputAuto:
		return OutputAuto, nil
	case OutputCard, OutputPCSpeaker:
		return Output(s), nil
	}
	return "", fmt.Errorf("unknown output %q (use auto, card or pcspeaker)", s)
}

// Options of one sound
type Options struct {
	// Volume from 0 to 1; 0 means DefaultVolume. The PC speaker has no volume.
	Volume float64
	// Repeat plays the sound this many times; 0 means once
	Repeat int
	// Wave of synthesized tones; "" means sine
	Wave Waveform
	// Output picks the device; "" means auto
	Output Output
}

// normalize fills the defaults in and checks the ranges
func (o Options) normalize() (Options, error) {
	if math.IsNaN(o.Volume) || o.Volume < 0 || o.Volume > 1 {
		return o, fmt.Errorf("volume must be between 0 and 1, got %v", o.Volume)
	}
	if o.Volume == 0 {
		o.Volume = DefaultVolume
	}
	if o.Repeat < 0 || o.Repeat > MaxRepeat {
		return o, fmt.Errorf("repeat must be between 1 and %d, got %d", MaxRepeat, o.Repeat)
	}
	if o.Repeat == 0 {
		o.Repeat = 1
	}
	wave, err := ParseWaveform(string(o.Wave))
	if err != nil {
		return o, err
	}
	o.Wave = wave
	output, err := ParseOutput(string(o.Output))
	if err != nil {
		return o, err
	}
	o.Output = output
	return o, nil
}

// Card plays PCM on a sound card: signed 16 bit little endian stereo frames
// at SampleRate. Play returns once the sound has played or ctx is done.
type Card interface {
	Play(ctx context.Context, pcm io.Reader, volume float64) error
}

// Speaker sounds one tone at a time, like the PC speaker; a frequency of 0 is
// silence. Tone returns once the tone has played or ctx is done.
type Speaker interface {
	Tone(ctx context.Context, freq float64, d time.Duration) error
	Close() error
}

// Status tells which outputs work
type Status struct {
	SoundCard bool `json:"soundCard"`
	PCSpeaker bool `json:"pcSpeaker"`
	Playing   int  `json:"playing"`
	// CardError says why the sound card does not work
	CardError string `json:"cardError,omitempty"`
	// SpeakerError says why the PC speaker does not work
	SpeakerError string `json:"speakerError,omitempty"`
}

// Player plays sounds on this machine. One Player serves the whole process,
// because a sound card can only be opened once (see Default).
type Player struct {
	openCard    func() (Card, error)
	openSpeaker func() (Speaker, error)

	cardOnce sync.Once
	card     Card
	cardErr  error

	mu      sync.Mutex
	playing map[uint64]*Playback
	nextID  uint64
	//speakerMu lets one sound at a time use the PC speaker, which has a
	//single tone generator
	speakerMu sync.Mutex
}

// NewPlayer returns a Player with these outputs; tests pass fakes. The sound
// card is opened once, on first use; the speaker is opened for every sound.
func NewPlayer(openCard func() (Card, error), openSpeaker func() (Speaker, error)) *Player {
	return &Player{
		openCard:    openCard,
		openSpeaker: openSpeaker,
		playing:     map[uint64]*Playback{},
	}
}

var (
	defaultOnce   sync.Once
	defaultPlayer *Player
)

// Default returns the Player of this process, using the real sound card and
// PC speaker
func Default() *Player {
	defaultOnce.Do(func() {
		defaultPlayer = NewPlayer(openOtoCard, openPCSpeaker)
	})
	return defaultPlayer
}

// soundCard opens the sound card on first use. A card that failed to start
// stays unavailable until ArozOS restarts: oto opens the device only once.
func (p *Player) soundCard() (Card, error) {
	p.cardOnce.Do(func() {
		if p.openCard == nil {
			p.cardErr = errors.New("no sound card support")
			return
		}
		p.card, p.cardErr = p.openCard()
		if p.cardErr == nil && p.card == nil {
			p.cardErr = errors.New("no sound card")
		}
	})
	return p.card, p.cardErr
}

// pcSpeaker opens the PC speaker for one sound
func (p *Player) pcSpeaker() (Speaker, error) {
	if p.openSpeaker == nil {
		return nil, errors.New("no PC speaker support")
	}
	s, err := p.openSpeaker()
	if err == nil && s == nil {
		err = errors.New("no PC speaker")
	}
	return s, err
}

// Status opens the outputs that are not open yet and tells which work
func (p *Player) Status() Status {
	st := Status{}
	if _, err := p.soundCard(); err != nil {
		st.CardError = err.Error()
	} else {
		st.SoundCard = true
	}
	if s, err := p.pcSpeaker(); err != nil {
		st.SpeakerError = err.Error()
	} else {
		s.Close()
		st.PCSpeaker = true
	}
	p.mu.Lock()
	st.Playing = len(p.playing)
	p.mu.Unlock()
	return st
}

// Available reports whether any output works
func (p *Player) Available() bool {
	st := p.Status()
	return st.SoundCard || st.PCSpeaker
}

// Playback is one sound that is playing
type Playback struct {
	id     uint64
	cancel context.CancelFunc
	done   chan struct{}
	err    error
	output Output
}

// Wait blocks until the sound ends and returns why it ended: nil when it
// played to the end, ErrStopped when Stop ended it
func (pb *Playback) Wait() error {
	<-pb.done
	return pb.err
}

// Output tells which device plays the sound
func (pb *Playback) Output() Output {
	return pb.output
}

// Stop ends the sound
func (pb *Playback) Stop() {
	pb.cancel()
}

// Stop ends every sound that is playing and returns how many there were
func (p *Player) Stop() int {
	p.mu.Lock()
	list := make([]*Playback, 0, len(p.playing))
	for _, pb := range p.playing {
		list = append(list, pb)
	}
	p.mu.Unlock()
	for _, pb := range list {
		pb.Stop()
	}
	return len(list)
}

// start reserves a slot and runs play in the background. The playback ends
// on its own after limit, so a stuck device cannot hold a slot forever.
func (p *Player) start(output Output, limit time.Duration, play func(ctx context.Context) error) (*Playback, error) {
	p.mu.Lock()
	if len(p.playing) >= MaxConcurrent {
		p.mu.Unlock()
		return nil, ErrBusy
	}
	p.nextID++
	ctx, cancel := context.WithCancel(context.Background())
	pb := &Playback{id: p.nextID, cancel: cancel, done: make(chan struct{}), output: output}
	p.playing[pb.id] = pb
	p.mu.Unlock()

	go func() {
		defer close(pb.done)
		defer func() {
			p.mu.Lock()
			delete(p.playing, pb.id)
			p.mu.Unlock()
			cancel()
		}()
		timed, stopTimer := context.WithTimeout(ctx, limit)
		defer stopTimer()
		err := play(timed)
		switch {
		case err == nil:
		case ctx.Err() != nil:
			//Stop was called
			err = ErrStopped
		case errors.Is(err, context.DeadlineExceeded):
			err = errors.New("the audio device did not finish in time")
		}
		pb.err = err
	}()
	return pb, nil
}

// PlayNotes starts a tone pattern and returns at once; Wait on the result to
// block until it ends. The outputs are checked before it returns, so an
// error here means nothing plays.
func (p *Player) PlayNotes(notes []Note, opts Options) (*Playback, error) {
	opts, err := opts.normalize()
	if err != nil {
		return nil, err
	}
	total, err := PatternDuration(notes)
	if err != nil {
		return nil, err
	}
	total *= time.Duration(opts.Repeat)
	if total > MaxPlayDuration {
		return nil, fmt.Errorf("the sound would play for %s, longer than %s", total.Round(time.Second), MaxPlayDuration)
	}
	limit := total + cardStartTimeout

	//The sound card first, unless the caller asked for the PC speaker
	var cardErr error
	if opts.Output != OutputPCSpeaker {
		card, err := p.soundCard()
		if err == nil {
			return p.start(OutputCard, limit, func(ctx context.Context) error {
				return card.Play(ctx, newToneReader(notes, opts.Wave, opts.Repeat), opts.Volume)
			})
		}
		if opts.Output == OutputCard {
			return nil, fmt.Errorf("sound card: %w", err)
		}
		cardErr = err
	}

	speaker, err := p.pcSpeaker()
	if err != nil {
		if cardErr != nil {
			return nil, fmt.Errorf("%w (sound card: %v; PC speaker: %v)", ErrNoOutput, cardErr, err)
		}
		return nil, fmt.Errorf("PC speaker: %w", err)
	}
	pb, err := p.start(OutputPCSpeaker, limit, func(ctx context.Context) error {
		defer speaker.Close()
		p.speakerMu.Lock()
		defer p.speakerMu.Unlock()
		return playOnSpeaker(ctx, speaker, notes, opts.Repeat)
	})
	if err != nil {
		speaker.Close()
	}
	return pb, err
}

// playOnSpeaker sounds the notes one by one; a slide steps through its
// frequencies every slideStep
func playOnSpeaker(ctx context.Context, s Speaker, notes []Note, repeat int) error {
	for r := 0; r < repeat; r++ {
		for _, n := range notes {
			if n.To <= 0 || n.Freq <= 0 {
				if err := s.Tone(ctx, n.Freq, n.Duration); err != nil {
					return err
				}
				continue
			}
			steps := int(n.Duration / slideStep)
			if steps < 1 {
				steps = 1
			}
			stepLen := n.Duration / time.Duration(steps)
			for i := 0; i < steps; i++ {
				f := n.Freq + (n.To-n.Freq)*float64(i)/float64(steps)
				if err := s.Tone(ctx, f, stepLen); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// slideStep is how often the PC speaker changes pitch during a slide
const slideStep = 20 * time.Millisecond

// PlayFile starts a WAV or MP3 file on the sound card and returns at once;
// name is only used for its extension. open is called for every repeat and
// must return the file from its start.
func (p *Player) PlayFile(name string, open func() (io.ReadSeekCloser, error), opts Options) (*Playback, error) {
	opts, err := opts.normalize()
	if err != nil {
		return nil, err
	}
	if opts.Output == OutputPCSpeaker {
		return nil, ErrToneOnly
	}
	format, err := formatOf(name)
	if err != nil {
		return nil, err
	}

	//Decode the header once up front, so a bad file fails here
	f, err := open()
	if err != nil {
		return nil, err
	}
	src, err := decode(format, f)
	f.Close()
	if err != nil {
		return nil, err
	}
	total := src.duration * time.Duration(opts.Repeat)
	if total > MaxPlayDuration {
		return nil, fmt.Errorf("the sound would play for %s, longer than %s", total.Round(time.Second), MaxPlayDuration)
	}

	card, err := p.soundCard()
	if err != nil {
		return nil, fmt.Errorf("sound card: %w", err)
	}
	return p.start(OutputCard, total+cardStartTimeout, func(ctx context.Context) error {
		stream := &repeatStream{format: format, open: open, left: opts.Repeat}
		defer stream.Close()
		return card.Play(ctx, stream, opts.Volume)
	})
}

// repeatStream plays a file left times in a row, reopening it at each end
type repeatStream struct {
	format string
	open   func() (io.ReadSeekCloser, error)
	left   int
	file   io.ReadSeekCloser
	cur    io.Reader
}

func (r *repeatStream) Read(b []byte) (int, error) {
	for {
		if r.cur == nil {
			if r.left == 0 {
				return 0, io.EOF
			}
			r.left--
			f, err := r.open()
			if err != nil {
				return 0, err
			}
			src, err := decode(r.format, f)
			if err != nil {
				f.Close()
				return 0, err
			}
			r.file = f
			r.cur = src.pcm
		}
		n, err := r.cur.Read(b)
		if err == io.EOF {
			r.Close()
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, err
	}
}

// Close closes the file being read
func (r *repeatStream) Close() error {
	r.cur = nil
	if r.file != nil {
		err := r.file.Close()
		r.file = nil
		return err
	}
	return nil
}
