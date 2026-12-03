package agi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/robertkrimen/otto"
	"imuslab.com/arozos/mod/agi/static"
	"imuslab.com/arozos/mod/audio"
	"imuslab.com/arozos/mod/info/logger"
	"imuslab.com/arozos/mod/user"
)

/*
	AGI Audio Library

	Plays sounds on the server itself, so a script can sound a physical alarm
	when a disk reports SMART errors or a RAID array degrades. Sound goes to
	the sound card, or on Linux to the PC speaker when there is no sound card
	(tones only). Administrators only: a sound reaches everyone near the
	machine.

	requirelib("audio");
	audio.alarm("siren", {repeat: 3});
	audio.beep(880, 200);
	audio.playPattern([{freq: 1000, ms: 150}, {freq: 0, ms: 100}], {repeat: 4});
	audio.playFile("user:/Music/alarm.wav", {volume: 0.6, wait: false});
	audio.stop();
*/

// agiAudioPlayer is the player scripts use; tests swap in one over fake outputs
var agiAudioPlayer = audio.Default

func (g *Gateway) AudioLibRegister() {
	err := g.RegisterLib("audio", g.injectAudioFunctions)
	if err != nil {
		logger.PrintAndLog("Agi", fmt.Sprint(err), nil)
		os.Exit(1)
	}
}

// audioCallOptions are the options object of the play functions
type audioCallOptions struct {
	audio.Options
	//wait false returns at once and lets the sound play on
	wait bool
}

// parseAudioOptions reads {volume, repeat, wave, output, wait} from v,
// which may be undefined or null
func parseAudioOptions(v otto.Value) (audioCallOptions, error) {
	opts := audioCallOptions{wait: true}
	if v.IsUndefined() || v.IsNull() {
		return opts, nil
	}
	if !v.IsObject() {
		return opts, errors.New("options must be an object such as {volume: 0.5, repeat: 2}")
	}
	raw := struct {
		Volume *float64 `json:"volume"`
		Repeat *float64 `json:"repeat"`
		Wave   string   `json:"wave"`
		Output string   `json:"output"`
		Wait   *bool    `json:"wait"`
	}{}
	if err := exportJSON(v, &raw); err != nil {
		return opts, fmt.Errorf("invalid options: %w", err)
	}
	if raw.Volume != nil {
		opts.Volume = *raw.Volume
	}
	if raw.Repeat != nil {
		if *raw.Repeat != float64(int(*raw.Repeat)) {
			return opts, fmt.Errorf("repeat must be a whole number, got %v", *raw.Repeat)
		}
		opts.Repeat = int(*raw.Repeat)
	}
	opts.Wave = audio.Waveform(raw.Wave)
	opts.Output = audio.Output(raw.Output)
	if raw.Wait != nil {
		opts.wait = *raw.Wait
	}
	return opts, nil
}

// exportJSON converts a JS value to a Go value through JSON, which copes with
// every array and object shape Otto exports
func exportJSON(v otto.Value, out interface{}) error {
	exported, err := v.Export()
	if err != nil {
		return err
	}
	b, err := json.Marshal(exported)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, out)
}

// parseAudioNotes reads a pattern: an array of {freq, ms, to} objects or of
// [freq, ms] / [freq, ms, to] arrays. freq 0 is a rest.
func parseAudioNotes(v otto.Value) ([]audio.Note, error) {
	if !v.IsObject() || v.Class() != "Array" {
		return nil, errors.New("the pattern must be an array of notes such as [{freq: 880, ms: 200}]")
	}
	var items []json.RawMessage
	if err := exportJSON(v, &items); err != nil {
		return nil, fmt.Errorf("invalid pattern: %w", err)
	}
	notes := make([]audio.Note, 0, len(items))
	for i, item := range items {
		item = bytes.TrimSpace(item)
		var freq, ms, to float64
		switch {
		case len(item) > 0 && item[0] == '{':
			n := struct {
				Freq *float64 `json:"freq"`
				Ms   *float64 `json:"ms"`
				To   float64  `json:"to"`
			}{}
			if err := json.Unmarshal(item, &n); err != nil || n.Freq == nil || n.Ms == nil {
				return nil, fmt.Errorf("note %d needs freq and ms numbers", i+1)
			}
			freq, ms, to = *n.Freq, *n.Ms, n.To
		case len(item) > 0 && item[0] == '[':
			var a []float64
			if err := json.Unmarshal(item, &a); err != nil || len(a) < 2 || len(a) > 3 {
				return nil, fmt.Errorf("note %d must be [freq, ms] or [freq, ms, to]", i+1)
			}
			freq, ms = a[0], a[1]
			if len(a) == 3 {
				to = a[2]
			}
		default:
			return nil, fmt.Errorf("note %d must be {freq, ms} or [freq, ms]", i+1)
		}
		notes = append(notes, audio.Note{Freq: freq, To: to, Duration: time.Duration(ms * float64(time.Millisecond))})
	}
	return notes, nil
}

func (g *Gateway) injectAudioFunctions(payload *static.AgiLibInjectionPayload) {
	vm := payload.VM
	u := payload.User
	scriptFsh := payload.ScriptFsh

	raise := func(err error) otto.Value {
		return g.RaiseError(vm, errNameAudio, err)
	}

	//Every call needs an administrator: the sound reaches the whole room
	mustBeAdmin := func() {
		if u == nil || !u.IsAdmin() {
			panic(g.scriptError(vm, errNamePermission, "audio needs administrator rights"))
		}
	}

	//finish logs the sound and waits for it when the script asked to.
	//true: played to the end (or still playing in the background); false:
	//audio.stop() ended it.
	finish := func(pb *audio.Playback, what string, opts audioCallOptions) otto.Value {
		logger.PrintAndLog("Audio", fmt.Sprintf("%s plays %s on the %s", audioPlayerName(u), what, audioOutputName(pb.Output())), nil)
		if !opts.wait {
			go func() {
				if err := pb.Wait(); err != nil && !errors.Is(err, audio.ErrStopped) {
					logger.PrintAndLog("Audio", fmt.Sprintf("%s for %s failed", what, audioPlayerName(u)), err)
				}
			}()
			return otto.TrueValue()
		}
		err := pb.Wait()
		if errors.Is(err, audio.ErrStopped) {
			return otto.FalseValue()
		}
		if err != nil {
			return raise(err)
		}
		return otto.TrueValue()
	}

	playNotes := func(notes []audio.Note, what string, optsArg otto.Value, defaultWave audio.Waveform) otto.Value {
		opts, err := parseAudioOptions(optsArg)
		if err != nil {
			return raise(err)
		}
		if opts.Wave == "" {
			opts.Wave = defaultWave
		}
		pb, err := agiAudioPlayer().PlayNotes(notes, opts.Options)
		if err != nil {
			return raise(err)
		}
		return finish(pb, what, opts)
	}

	//isAvailable() => true when a sound card or PC speaker works
	vm.Set("_audio_isAvailable", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		if agiAudioPlayer().Available() {
			return otto.TrueValue()
		}
		return otto.FalseValue()
	})

	//status() => {soundCard, pcSpeaker, playing, cardError, speakerError}
	vm.Set("_audio_status", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		st := agiAudioPlayer().Status()
		b, _ := json.Marshal(st)
		v, err := vm.Run("(" + string(b) + ")")
		if err != nil {
			return raise(err)
		}
		return v
	})

	//presets() => the names alarm() accepts
	vm.Set("_audio_presets", func(call otto.FunctionCall) otto.Value {
		v, _ := vm.ToValue(audio.PresetNames())
		return v
	})

	//beep([freq=880], [ms=200], [options]) => true
	vm.Set("_audio_beep", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		freq, ms := 880.0, 200.0
		if a := call.Argument(0); !a.IsUndefined() && !a.IsNull() {
			f, err := a.ToFloat()
			if err != nil {
				return raise(err)
			}
			freq = f
		}
		if a := call.Argument(1); !a.IsUndefined() && !a.IsNull() {
			m, err := a.ToFloat()
			if err != nil {
				return raise(err)
			}
			ms = m
		}
		notes := []audio.Note{{Freq: freq, Duration: time.Duration(ms * float64(time.Millisecond))}}
		return playNotes(notes, fmt.Sprintf("a %v Hz beep", freq), call.Argument(2), audio.Square)
	})

	//playPattern(notes, [options]) => true
	vm.Set("_audio_playPattern", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		notes, err := parseAudioNotes(call.Argument(0))
		if err != nil {
			return raise(err)
		}
		return playNotes(notes, fmt.Sprintf("a %d note pattern", len(notes)), call.Argument(1), audio.Sine)
	})

	//alarm([name="alarm"], [options]) => true
	vm.Set("_audio_alarm", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		name := getOttoStringArg(call, 0)
		if name == "" {
			name = "alarm"
		}
		preset, err := audio.LookupPreset(name)
		if err != nil {
			return raise(err)
		}
		return playNotes(preset.Notes, "the "+name+" sound", call.Argument(1), preset.Wave)
	})

	//playFile(vpath, [options]) => true; WAV or MP3, sound card only
	vm.Set("_audio_playFile", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		vpath := getOttoStringArg(call, 0)
		if vpath == "" {
			return raise(errors.New("the file to play is not given"))
		}
		vpath = static.RelativeVpathRewrite(scriptFsh, vpath, vm, u)
		if !u.CanRead(vpath) {
			return g.raisePermissionDenied(vm, vpath)
		}
		opts, err := parseAudioOptions(call.Argument(1))
		if err != nil {
			return raise(err)
		}
		fsh, rpath, err := static.VirtualPathToRealPath(vpath, u)
		if err != nil {
			return raise(err)
		}
		info, err := fsh.FileSystemAbstraction.Stat(rpath)
		if err != nil {
			return raise(fmt.Errorf("cannot open %s: %w", vpath, err))
		}
		if info.IsDir() {
			return raise(fmt.Errorf("%s is a folder", vpath))
		}
		if info.Size() > audio.MaxFileSize {
			return raise(fmt.Errorf("%s is larger than %d MB", vpath, audio.MaxFileSize>>20))
		}
		//Read it whole, so a sound playing on after the script ends holds
		//no file open
		data, err := fsh.FileSystemAbstraction.ReadFile(rpath)
		if err != nil {
			return raise(err)
		}
		open := func() (io.ReadSeekCloser, error) {
			return audioBytes{bytes.NewReader(data)}, nil
		}
		pb, err := agiAudioPlayer().PlayFile(vpath, open, opts.Options)
		if err != nil {
			return raise(err)
		}
		return finish(pb, vpath, opts)
	})

	//stop() => how many sounds it ended
	vm.Set("_audio_stop", func(call otto.FunctionCall) otto.Value {
		mustBeAdmin()
		v, _ := vm.ToValue(agiAudioPlayer().Stop())
		return v
	})

	vm.Run(`
		var audio = {};
		audio.isAvailable = _audio_isAvailable;
		audio.status = _audio_status;
		audio.presets = _audio_presets;
		audio.beep = _audio_beep;
		audio.playPattern = _audio_playPattern;
		audio.alarm = _audio_alarm;
		audio.playFile = _audio_playFile;
		audio.stop = _audio_stop;
	`)
}

// audioBytes is a file read into memory, closable for PlayFile
type audioBytes struct {
	*bytes.Reader
}

func (audioBytes) Close() error { return nil }

func audioPlayerName(u *user.User) string {
	if u == nil {
		return "a system script"
	}
	return u.Username
}

func audioOutputName(o audio.Output) string {
	if o == audio.OutputPCSpeaker {
		return "PC speaker"
	}
	return "sound card"
}
