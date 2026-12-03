//go:build darwin || windows || (linux && (amd64 || 386 || arm || arm64 || riscv64 || loong64 || ppc64le))

// oto drives the sound card through purego, which has no port for the other
// targets (linux/mipsle among the release builds); see card_none.go

package audio

import (
	"context"
	"errors"
	"io"
	"runtime"
	"time"

	"github.com/ebitengine/oto/v3"
)

// otoCard is the sound card, through oto
type otoCard struct {
	ctx *oto.Context
}

// openOtoCard starts the sound card. oto allows this once per process.
func openOtoCard() (Card, error) {
	ctx, ready, err := oto.NewContext(&oto.NewContextOptions{
		SampleRate:      SampleRate,
		ChannelCount:    channelCount,
		Format:          oto.FormatSignedInt16LE,
		ApplicationName: "ArozOS",
	})
	if err != nil {
		return nil, err
	}
	select {
	case <-ready:
	case <-time.After(cardStartTimeout):
		return nil, errors.New("the sound card did not start in time")
	}
	//A device that failed to open reports it here, not from NewContext
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &otoCard{ctx: ctx}, nil
}

// cardPoll is how often Play checks whether the sound has ended
const cardPoll = 20 * time.Millisecond

func (c *otoCard) Play(ctx context.Context, pcm io.Reader, volume float64) error {
	player := c.ctx.NewPlayer(pcm)
	player.SetVolume(volume)
	player.Play()
	//oto closes a player that becomes unreachable, even mid sound
	defer runtime.KeepAlive(player)

	tick := time.NewTicker(cardPoll)
	defer tick.Stop()
	for player.IsPlaying() {
		select {
		case <-ctx.Done():
			player.Pause()
			return ctx.Err()
		case <-tick.C:
		}
		if err := c.ctx.Err(); err != nil {
			player.Pause()
			return err
		}
	}
	return player.Err()
}
