package parity

import (
	"crypto/sha256"
	"fmt"
	"sync"

	"github.com/klauspost/reedsolomon"
)

// Limits and defaults of a set (FORMAT.md 6.3).
const (
	// MaxDataDrives is the most data drives a set may have.
	MaxDataDrives = 64
	// MaxParityDrives is the most parity drives a set may have.
	MaxParityDrives = 2

	// DefaultBlockSize is the block size of a new set.
	DefaultBlockSize = 256 << 10
	// MinBlockSize and MaxBlockSize bound the block size.
	MinBlockSize = 4 << 10
	MaxBlockSize = 1 << 20

	// DefaultSegmentBlocks is how many stripes a parity segment of a new set
	// holds: 64 MiB at the default block size.
	DefaultSegmentBlocks = 256
	// MaxSegmentBlocks bounds the stripes of a segment.
	MaxSegmentBlocks = 4096

	// maxPositions bounds the positions of a drive: 4 PiB at 4 KiB blocks.
	maxPositions = int64(1) << 40

	codeRAID6 = "raid6"
	sumSize   = 16
)

// sum is the first 16 bytes of the SHA-256 of a block.
type sum [sumSize]byte

func blockSum(b []byte) sum {
	h := sha256.Sum256(b)
	var s sum
	copy(s[:], h[:sumSize])
	return s
}

func (s sum) zero() bool { return s == sum{} }

// gfExp holds the powers of the generator 2 in GF(2^8) with the polynomial
// x^8 + x^4 + x^3 + x^2 + 1 (0x11D), the field of the Reed-Solomon library.
var gfExp = func() [255]byte {
	var t [255]byte
	x := 1
	for i := range t {
		t[i] = byte(x)
		x <<= 1
		if x&0x100 != 0 {
			x ^= 0x11D
		}
	}
	return t
}()

// coefficient is the factor of data lane c in parity lane j: 1 for parity 0
// (XOR), 2^c for parity 1, as in RAID 6. It depends only on the lane, so a
// drive can join a set without the parity of the others changing.
func coefficient(j, c int) byte {
	if j == 0 {
		return 1
	}
	return gfExp[c%255]
}

// matrix returns the parity rows of the code for lanes data lanes.
func matrix(lanes, parity int) [][]byte {
	m := make([][]byte, parity)
	for j := range m {
		m[j] = make([]byte, lanes)
		for c := range lanes {
			m[j][c] = coefficient(j, c)
		}
	}
	return m
}

var encoders sync.Map // [2]int{lanes, parity} -> reedsolomon.Encoder

// encoder returns the coder of a stripe with lanes data blocks and parity
// parity blocks.
func encoder(lanes, parity int) (reedsolomon.Encoder, error) {
	if lanes < 1 || lanes > MaxDataDrives || parity < 1 || parity > MaxParityDrives {
		return nil, fmt.Errorf("parity: no code for %d data and %d parity drives", lanes, parity)
	}
	key := [2]int{lanes, parity}
	if e, ok := encoders.Load(key); ok {
		return e.(reedsolomon.Encoder), nil
	}
	e, err := reedsolomon.New(lanes, parity, reedsolomon.WithCustomMatrix(matrix(lanes, parity)))
	if err != nil {
		return nil, err
	}
	actual, _ := encoders.LoadOrStore(key, e)
	return actual.(reedsolomon.Encoder), nil
}

// blocksOf is the number of blocks a file of size bytes takes.
func blocksOf(size int64, block int) int64 {
	if size <= 0 {
		return 0
	}
	return (size-1)/int64(block) + 1
}

func validBlockSize(b int) bool {
	return b >= MinBlockSize && b <= MaxBlockSize && b&(b-1) == 0
}
