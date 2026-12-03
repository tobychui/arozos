//go:build linux

package audio

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

const (
	//kiocsound starts a console tone; its argument is the PIT divisor, 0 stops
	kiocsound = 0x4B2F
	//pitClock is the frequency of the programmable interval timer, in Hz
	pitClock = 1193180
)

// consoles take the KIOCSOUND ioctl; the first one that opens is used
var consoles = []string{"/dev/tty0", "/dev/console", "/dev/vc/0"}

// inputDevices lists the kernel input devices; the pcspkr driver registers
// the PC speaker there
const inputDevices = "/proc/bus/input/devices"

// pcSpeaker sounds tones through the console, as the beep tool does. It needs
// root (or CAP_SYS_TTY_CONFIG) and the pcspkr kernel module.
type pcSpeaker struct {
	f *os.File
}

// hasPCSpeaker tells whether the kernel input device list has a PC speaker.
// Without one the console ioctl succeeds but nothing sounds.
func hasPCSpeaker(devices []byte) bool {
	return bytes.Contains(devices, []byte(`Name="PC Speaker"`)) || bytes.Contains(devices, []byte("pcspkr"))
}

func openPCSpeaker() (Speaker, error) {
	devices, err := os.ReadFile(inputDevices)
	if err != nil {
		return nil, fmt.Errorf("cannot look for a PC speaker: %w", err)
	}
	if !hasPCSpeaker(devices) {
		return nil, errors.New("no PC speaker (the pcspkr kernel module is not loaded)")
	}
	var lastErr error
	for _, path := range consoles {
		f, err := os.OpenFile(path, os.O_WRONLY, 0)
		if err != nil {
			lastErr = err
			continue
		}
		if err := unix.IoctlSetInt(int(f.Fd()), kiocsound, 0); err != nil {
			f.Close()
			lastErr = fmt.Errorf("%s: %w", path, err)
			continue
		}
		return &pcSpeaker{f: f}, nil
	}
	return nil, fmt.Errorf("cannot use the PC speaker (ArozOS needs root for it): %w", lastErr)
}

func (s *pcSpeaker) set(freq float64) error {
	div := 0
	if freq > 0 {
		div = int(pitClock/freq + 0.5)
	}
	return unix.IoctlSetInt(int(s.f.Fd()), kiocsound, div)
}

func (s *pcSpeaker) Tone(ctx context.Context, freq float64, d time.Duration) error {
	if err := s.set(freq); err != nil {
		return err
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
	if err := s.set(0); err != nil {
		return err
	}
	return ctx.Err()
}

func (s *pcSpeaker) Close() error {
	s.set(0)
	return s.f.Close()
}
