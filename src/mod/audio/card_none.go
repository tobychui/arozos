//go:build !(darwin || windows || (linux && (amd64 || 386 || arm || arm64 || riscv64 || loong64 || ppc64le)))

package audio

import (
	"errors"
	"runtime"
)

// openOtoCard: oto cannot be built for this target without CGO, so only the
// PC speaker is left
func openOtoCard() (Card, error) {
	return nil, errors.New("no sound card support on " + runtime.GOOS + "/" + runtime.GOARCH)
}
