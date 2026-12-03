package agi

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/audio"
	"imuslab.com/arozos/mod/permission"
)

// audioTestCard records the PCM scripts send to the sound card. With block
// set a sound plays until it is stopped.
type audioTestCard struct {
	mu      sync.Mutex
	bytes   int
	plays   int
	volume  float64
	block   bool
	started chan struct{}
}

func (c *audioTestCard) Play(ctx context.Context, pcm io.Reader, volume float64) error {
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

func (c *audioTestCard) played() (int, int, float64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.plays, c.bytes, c.volume
}

// newAudioTestVM returns a VM with the audio library for a user with a
// test:/ drive; the library plays on card, and there is no PC speaker
func newAudioTestVM(t *testing.T, admin bool, card *audioTestCard) (*otto.Otto, *audio.Player, string) {
	t.Helper()
	u, dir := newFsTestUser(t)
	if admin {
		u.PermissionGroup = []*permission.PermissionGroup{{Name: "administrator", IsAdmin: true}}
	}
	player := audio.NewPlayer(
		func() (audio.Card, error) { return card, nil },
		func() (audio.Speaker, error) { return nil, errors.New("no pcspkr") },
	)
	saved := agiAudioPlayer
	agiAudioPlayer = func() *audio.Player { return player }
	t.Cleanup(func() {
		player.Stop()
		agiAudioPlayer = saved
	})
	vm := otto.New()
	minimalGateway().injectAudioFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
	return vm, player, dir
}

// framesOfMs is how many sound card frames a sound of ms milliseconds has
func framesOfMs(ms int) int {
	return int(float64(ms)/1000*audio.SampleRate + 0.5)
}

// wav16 builds a mono 16 bit WAV file at the sound card rate
func wav16(frames int) []byte {
	data := make([]byte, frames*2)
	b := []byte("RIFF\x00\x00\x00\x00WAVEfmt \x10\x00\x00\x00")
	fmtc := make([]byte, 16)
	binary.LittleEndian.PutUint16(fmtc[0:], 1)
	binary.LittleEndian.PutUint16(fmtc[2:], 1)
	binary.LittleEndian.PutUint32(fmtc[4:], audio.SampleRate)
	binary.LittleEndian.PutUint32(fmtc[8:], audio.SampleRate*2)
	binary.LittleEndian.PutUint16(fmtc[12:], 2)
	binary.LittleEndian.PutUint16(fmtc[14:], 16)
	b = append(b, fmtc...)
	b = append(b, []byte("data")...)
	size := make([]byte, 4)
	binary.LittleEndian.PutUint32(size, uint32(len(data)))
	b = append(b, size...)
	b = append(b, data...)
	binary.LittleEndian.PutUint32(b[4:], uint32(len(b)-8))
	return b
}

func TestAudioLibObjectExposed(t *testing.T) {
	vm, _, _ := newAudioTestVM(t, true, &audioTestCard{})
	for _, fn := range []string{"isAvailable", "status", "presets", "beep", "playPattern", "alarm", "playFile", "stop"} {
		val, err := vm.Run(`typeof audio.` + fn)
		if err != nil {
			t.Fatalf("typeof audio.%s: %v", fn, err)
		}
		if s, _ := val.ToString(); s != "function" {
			t.Errorf("audio.%s is %q, want a function", fn, s)
		}
	}
}

// A sound reaches everyone near the server, so only administrators play one
func TestAudioLibNeedsAdmin(t *testing.T) {
	card := &audioTestCard{}
	vm, _, _ := newAudioTestVM(t, false, card)
	calls := []string{`audio.isAvailable()`, `audio.status()`, `audio.beep()`, `audio.alarm("siren")`,
		`audio.playPattern([[440, 100]])`, `audio.playFile("test:/a.wav")`, `audio.stop()`}
	for _, call := range calls {
		val, err := vm.Run(`var r = "no error"; try { ` + call + `; } catch (e) { r = e.name; } r;`)
		if err != nil {
			t.Fatalf("%s: %v", call, err)
		}
		if got, _ := val.ToString(); got != errNamePermission {
			t.Errorf("%s threw %q, want %s", call, got, errNamePermission)
		}
	}
	if plays, _, _ := card.played(); plays != 0 {
		t.Errorf("a non-admin script played %d sounds", plays)
	}
	//The preset names are no secret
	if _, err := vm.Run(`audio.presets()`); err != nil {
		t.Errorf("presets(): %v", err)
	}
}

func TestAudioLibPlays(t *testing.T) {
	alarm, _ := audio.LookupPreset("warning")
	cases := []struct {
		name       string
		script     string
		wantFrames int
		wantVolume float64
	}{
		{"beep defaults", `audio.beep()`, framesOfMs(200), audio.DefaultVolume},
		{"beep with volume", `audio.beep(440, 100, {volume: 0.25})`, framesOfMs(100), 0.25},
		{"preset repeated", `audio.alarm("warning", {repeat: 2})`, -2, audio.DefaultVolume},
		{"pattern of objects", `audio.playPattern([{freq: 600, ms: 100, to: 900}, {freq: 0, ms: 50}])`, framesOfMs(100) + framesOfMs(50), audio.DefaultVolume},
		{"pattern of arrays", `audio.playPattern([[880, 100], [0, 100]], {repeat: 3, wave: "triangle"})`, 3 * 2 * framesOfMs(100), audio.DefaultVolume},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			card := &audioTestCard{}
			vm, _, _ := newAudioTestVM(t, true, card)
			val, err := vm.Run(c.script)
			if err != nil {
				t.Fatalf("%s: %v", c.script, err)
			}
			if b, _ := val.ToBoolean(); !b {
				t.Errorf("%s returned %v, want true", c.script, val)
			}
			want := c.wantFrames
			if want == -2 {
				want = 0
				for _, n := range alarm.Notes {
					want += framesOfMs(int(n.Duration / time.Millisecond))
				}
				want *= 2
			}
			plays, bytes, volume := card.played()
			if plays != 1 || bytes != want*4 || volume != c.wantVolume {
				t.Errorf("card played %d sounds, %d bytes at volume %v; want 1, %d bytes at %v", plays, bytes, volume, want*4, c.wantVolume)
			}
		})
	}
}

func TestAudioLibErrors(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string
	}{
		{"unknown preset", `audio.alarm("fanfare")`, "unknown sound"},
		{"pattern not an array", `audio.playPattern("loud")`, "must be an array"},
		{"note without ms", `audio.playPattern([{freq: 440}])`, "needs freq and ms"},
		{"note of one number", `audio.playPattern([[440]])`, "[freq, ms]"},
		{"empty pattern", `audio.playPattern([])`, "no notes"},
		{"frequency too low", `audio.beep(5, 100)`, "frequency"},
		{"volume too high", `audio.beep(440, 100, {volume: 2})`, "volume"},
		{"fractional repeat", `audio.alarm("beep", {repeat: 1.5})`, "whole number"},
		{"options not an object", `audio.beep(440, 100, "loud")`, "options must be an object"},
		{"unknown wave", `audio.beep(440, 100, {wave: "noise"})`, "waveform"},
		{"pc speaker missing", `audio.beep(440, 100, {output: "pcspeaker"})`, "PC speaker"},
		{"missing file", `audio.playFile("test:/nothing.wav")`, "cannot open"},
		{"no file given", `audio.playFile()`, "not given"},
		{"text file", `audio.playFile("test:/notes.txt")`, "use WAV or MP3"},
		{"file to the pc speaker", `audio.playFile("test:/a.wav", {output: "pcspeaker"})`, "only plays tones"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			vm, _, dir := newAudioTestVM(t, true, &audioTestCard{})
			os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("hello"), 0644)
			os.WriteFile(filepath.Join(dir, "a.wav"), wav16(10), 0644)
			val, err := vm.Run(`var r = "no error"; try { ` + c.script + `; } catch (e) { r = e.name + ": " + e.message; } r;`)
			if err != nil {
				t.Fatalf("the error escaped the try block: %v", err)
			}
			got, _ := val.ToString()
			if !strings.HasPrefix(got, errNameAudio+": ") || !strings.Contains(got, c.want) {
				t.Errorf("%s threw %q, want an %s containing %q", c.script, got, errNameAudio, c.want)
			}
		})
	}
}

func TestAudioLibPlayFile(t *testing.T) {
	card := &audioTestCard{}
	vm, _, dir := newAudioTestVM(t, true, card)
	if err := os.WriteFile(filepath.Join(dir, "alarm.wav"), wav16(441), 0644); err != nil {
		t.Fatal(err)
	}
	val, err := vm.Run(`audio.playFile("test:/alarm.wav", {repeat: 2, volume: 0.5})`)
	if err != nil {
		t.Fatalf("playFile: %v", err)
	}
	if b, _ := val.ToBoolean(); !b {
		t.Errorf("playFile returned %v, want true", val)
	}
	if _, bytes, volume := card.played(); bytes != 2*441*4 || volume != 0.5 {
		t.Errorf("card got %d bytes at volume %v, want %d at 0.5", bytes, volume, 2*441*4)
	}
}

// wait: false returns at once; audio.stop() ends the sound later
func TestAudioLibBackgroundAndStop(t *testing.T) {
	card := &audioTestCard{block: true, started: make(chan struct{}, 1)}
	vm, player, _ := newAudioTestVM(t, true, card)
	val, err := vm.Run(`audio.alarm("siren", {wait: false})`)
	if err != nil {
		t.Fatalf("alarm: %v", err)
	}
	if b, _ := val.ToBoolean(); !b {
		t.Errorf("alarm returned %v, want true", val)
	}
	<-card.started
	if st := player.Status(); st.Playing != 1 {
		t.Fatalf("%d sounds playing, want 1", st.Playing)
	}
	val, err = vm.Run(`audio.stop()`)
	if err != nil {
		t.Fatalf("stop: %v", err)
	}
	if n, _ := val.ToInteger(); n != 1 {
		t.Errorf("stop() = %d, want 1", n)
	}
}

// A sound that audio.stop() ends returns false to the script waiting on it
func TestAudioLibStoppedReturnsFalse(t *testing.T) {
	card := &audioTestCard{block: true, started: make(chan struct{}, 1)}
	vm, player, _ := newAudioTestVM(t, true, card)
	result := make(chan string, 1)
	go func() {
		val, err := vm.Run(`audio.beep(440, 5000)`)
		if err != nil {
			result <- err.Error()
			return
		}
		s, _ := val.ToString()
		result <- s
	}()
	<-card.started
	player.Stop()
	if got := <-result; got != "false" {
		t.Errorf("beep returned %q after stop, want false", got)
	}
}

func TestAudioLibStatus(t *testing.T) {
	vm, _, _ := newAudioTestVM(t, true, &audioTestCard{})
	val, err := vm.Run(`var s = audio.status(); s.soundCard + "|" + s.pcSpeaker + "|" + s.playing + "|" + s.speakerError + "|" + audio.isAvailable()`)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if got, _ := val.ToString(); got != "true|false|0|no pcspkr|true" {
		t.Errorf("status = %q, want true|false|0|no pcspkr|true", got)
	}
}

func TestParseAudioNotes(t *testing.T) {
	cases := []struct {
		name    string
		script  string
		want    []audio.Note
		wantErr string
	}{
		{"objects", `[{freq: 440, ms: 100}, {freq: 600, ms: 50, to: 900}]`, []audio.Note{{Freq: 440, Duration: 100 * time.Millisecond}, {Freq: 600, To: 900, Duration: 50 * time.Millisecond}}, ""},
		{"arrays", `[[440, 100], [0, 20], [500, 30, 700]]`, []audio.Note{{Freq: 440, Duration: 100 * time.Millisecond}, {Duration: 20 * time.Millisecond}, {Freq: 500, To: 700, Duration: 30 * time.Millisecond}}, ""},
		{"mixed", `[[440, 100], {freq: 0, ms: 20}]`, []audio.Note{{Freq: 440, Duration: 100 * time.Millisecond}, {Duration: 20 * time.Millisecond}}, ""},
		{"a number", `[440]`, nil, "must be {freq, ms}"},
		{"text", `"beep"`, nil, "must be an array"},
		{"four numbers", `[[1, 2, 3, 4]]`, nil, "[freq, ms]"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			v, err := otto.New().Run("(" + c.script + ")")
			if err != nil {
				t.Fatal(err)
			}
			got, err := parseAudioNotes(v)
			if c.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), c.wantErr) {
					t.Fatalf("error = %v, want one containing %q", err, c.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseAudioNotes: %v", err)
			}
			if len(got) != len(c.want) {
				t.Fatalf("got %v, want %v", got, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Errorf("note %d = %+v, want %+v", i, got[i], c.want[i])
				}
			}
		})
	}
}
