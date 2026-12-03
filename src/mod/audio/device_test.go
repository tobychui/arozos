//go:build audiodevice

package audio

import (
	"os"
	"testing"
	"time"
)

// TestRealDevice plays the chime preset on this machine's real outputs. It
// only builds with the audiodevice tag, so CI never makes a sound:
//
//	go test -tags audiodevice -run TestRealDevice ./mod/audio/
//
// AUDIO_SILENT=1 plays silence instead, to check the device path quietly.
func TestRealDevice(t *testing.T) {
	p := Default()
	st := p.Status()
	t.Logf("status: %+v", st)
	if !st.SoundCard && !st.PCSpeaker {
		t.Skip("no audio output on this machine")
	}
	preset, _ := LookupPreset("chime")
	notes := preset.Notes
	if os.Getenv("AUDIO_SILENT") != "" {
		notes = []Note{{Duration: 300 * time.Millisecond}}
	}
	want, _ := PatternDuration(notes)

	started := time.Now()
	pb, err := p.PlayNotes(notes, Options{Wave: preset.Wave, Volume: 0.5})
	if err != nil {
		t.Fatalf("PlayNotes: %v", err)
	}
	if err := pb.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	took := time.Since(started)
	t.Logf("played %s on %s in %s", want, pb.Output(), took)
	if took < want {
		t.Errorf("Wait returned after %s, before the %s sound could play", took, want)
	}
	if took > want+3*time.Second {
		t.Errorf("Wait returned after %s for a %s sound", took, want)
	}
}
