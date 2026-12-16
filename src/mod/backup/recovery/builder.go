package recovery

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"sort"
	"sync"

	"github.com/klauspost/reedsolomon"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

// maxBuild is the most parity a Builder keeps in memory.
const maxBuild = 1 << 30

// encoders caches an encoder for each number of data and parity shards.
var encoders sync.Map

// encoder returns the Reed-Solomon code of FORMAT.md 7.3. The Cauchy matrix
// is part of the format.
func encoder(data, parity int) (reedsolomon.Encoder, error) {
	key := [2]int{data, parity}
	if e, ok := encoders.Load(key); ok {
		return e.(reedsolomon.Encoder), nil
	}
	e, err := reedsolomon.New(data, parity, reedsolomon.WithCauchyMatrix())
	if err != nil {
		return nil, err
	}
	encoders.Store(key, e)
	return e, nil
}

// Builder makes a record. Parity is a sum over the data, so segments can be
// added and taken out one at a time, and only the parity is in memory.
type Builder struct {
	g       Geometry
	enc     reedsolomon.Encoder
	parity  [][]byte // Parity shards of Stripes blocks
	members []Member
}

// NewBuilder starts an empty record.
func NewBuilder(g Geometry) (*Builder, error) {
	if err := g.validate(); err != nil {
		return nil, err
	}
	if g.parityBytes() > maxBuild {
		return nil, fmt.Errorf("a recovery record with %d bytes of parity is too large", g.parityBytes())
	}
	enc, err := encoder(g.Data, g.Parity)
	if err != nil {
		return nil, err
	}
	b := &Builder{g: g, enc: enc, parity: make([][]byte, g.Parity)}
	for i := range b.parity {
		b.parity[i] = make([]byte, g.Stripes*g.Block)
	}
	return b, nil
}

// LoadBuilder opens a record to change it. Damage to it gives
// backup.ErrCorrupt.
func LoadBuilder(ctx context.Context, s backend.Store, id ID) (*Builder, error) {
	r, err := Read(ctx, s, id)
	if err != nil {
		return nil, err
	}
	b, err := NewBuilder(r.Geometry)
	if err != nil {
		return nil, err
	}
	rc, err := s.Get(ctx, id.Name(), r.headerLen, r.parityBytes())
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	in := backend.ContextReader(ctx, rc)
	for j := range b.parity {
		if _, err := io.ReadFull(in, b.parity[j]); err != nil {
			return nil, err
		}
		for s := 0; s < r.Stripes; s++ {
			if sumOf(b.parity[j][s*r.Block:(s+1)*r.Block]) != r.ParitySums[j*r.Stripes+s] {
				return nil, fmt.Errorf("%w: a block of recovery record %s", backup.ErrCorrupt, id.Short())
			}
		}
	}
	b.members = r.Members
	return b, nil
}

// Geometry returns the shape of the record so far.
func (b *Builder) Geometry() Geometry { return b.g }

// Len is the number of segments.
func (b *Builder) Len() int { return len(b.members) }

// Members returns the segments.
func (b *Builder) Members() []Member { return b.members }

// Place finds room for a segment of the given size inside one lane, adding
// stripes when that is needed and the lanes stay within maxStripes. With
// stack unset a segment gets a lane of its own unless it fits into a gap.
//
// A segment inside one lane has at most one block in each stripe, so a
// record survives losing as many whole segments as it has parity blocks.
func (b *Builder) Place(length int64, maxStripes int, stack bool) (start int, ok bool) {
	taken := make([]cells, len(b.members))
	for i := range b.members {
		taken[i] = cells{b.members[i].Start, len(b.members[i].Sums)}
	}
	lane, off, stripes, ok := place(b.g, taken, Blocks(length, b.g.Block), maxStripes, stack)
	if !ok {
		return 0, false
	}
	b.grow(stripes)
	return lane*b.g.Stripes + off, true
}

// Room reports whether Place would find room in a record.
func (i *Info) Room(length int64, maxStripes int, stack bool) bool {
	taken := make([]cells, len(i.Refs))
	for n, r := range i.Refs {
		taken[n] = cells{int(r.Start), int(r.Blocks)}
	}
	_, _, _, ok := place(i.Geometry, taken, Blocks(length, i.Block), maxStripes, stack)
	return ok
}

// cells is a run of cells a segment takes.
type cells struct{ start, n int }

// place is Place on a list of taken cells. It returns the lane, the offset
// in it and how many stripes the record needs.
func place(g Geometry, taken []cells, blocks int64, maxStripes int, stack bool) (lane, off, stripes int, ok bool) {
	if blocks < 1 || blocks > int64(maxStripes) {
		return 0, 0, 0, false
	}
	need := int(blocks)
	// The cells each lane has taken, in order.
	type span struct{ from, to int }
	lanes := make([][]span, g.Data)
	for _, t := range taken {
		for c, left := t.start, t.n; left > 0; {
			lane, off := c/g.Stripes, c%g.Stripes
			k := min(left, g.Stripes-off)
			lanes[lane] = append(lanes[lane], span{off, off + k})
			c, left = c+k, left-k
		}
	}
	bestLane, bestOff, bestGap := -1, 0, 0
	lowLane, lowEnd := -1, 0
	for l, spans := range lanes {
		sort.Slice(spans, func(i, j int) bool { return spans[i].from < spans[j].from })
		end := 0
		for _, s := range append(spans, span{g.Stripes, g.Stripes}) {
			if gap := s.from - end; gap >= need && (bestLane < 0 || gap < bestGap) {
				bestLane, bestOff, bestGap = l, end, gap
			}
			if s.to > s.from {
				end = s.to
			}
		}
		if lowLane < 0 || end < lowEnd {
			lowLane, lowEnd = l, end
		}
	}
	if bestLane >= 0 {
		return bestLane, bestOff, g.Stripes, true
	}
	if (lowEnd > 0 && !stack) || lowEnd+need > maxStripes {
		return 0, 0, 0, false
	}
	return lowLane, lowEnd, lowEnd + need, true
}

// grow adds empty stripes. It needs every segment to lie inside one lane.
func (b *Builder) grow(stripes int) {
	if stripes <= b.g.Stripes {
		return
	}
	for i := range b.members {
		m := &b.members[i]
		m.Start = m.Start/b.g.Stripes*stripes + m.Start%b.g.Stripes
	}
	b.g.Stripes = stripes
	for j := range b.parity {
		p := make([]byte, stripes*b.g.Block)
		copy(p, b.parity[j])
		b.parity[j] = p
	}
}

// mix adds a segment's data to the parity, or takes it out again: the two
// are the same operation. It returns the checksums of the blocks.
func (b *Builder) mix(ctx context.Context, start int, length int64, r io.Reader) ([]Sum, error) {
	n := int(Blocks(length, b.g.Block))
	sums := make([]Sum, 0, n)
	batch := max(1, (1<<20)/b.g.Block)
	buf := make([]byte, min(batch, n)*b.g.Block)
	shards := make([][]byte, b.g.Parity)
	for done := 0; done < n; {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		lane, off := (start+done)/b.g.Stripes, (start+done)%b.g.Stripes
		k := min(batch, n-done, b.g.Stripes-off)
		chunk := buf[:k*b.g.Block]
		want := min(int64(len(chunk)), length)
		if _, err := io.ReadFull(r, chunk[:want]); err != nil {
			return nil, err
		}
		clear(chunk[want:])
		length -= want
		for i := 0; i < k; i++ {
			sums = append(sums, sumOf(chunk[i*b.g.Block:(i+1)*b.g.Block]))
		}
		for j := range shards {
			shards[j] = b.parity[j][off*b.g.Block : (off+k)*b.g.Block]
		}
		if err := b.enc.EncodeIdx(chunk, lane, shards); err != nil {
			return nil, err
		}
		done += k
	}
	return sums, nil
}

// Add covers a segment, whose data is read from r, at the cell Place
// returned, or anywhere free for a caller that lays out the record itself.
// After an error the record is unusable and must be thrown away.
func (b *Builder) Add(ctx context.Context, seg Segment, start int, r io.Reader) error {
	if err := seg.validate(); err != nil {
		return err
	}
	n := Blocks(seg.Length, b.g.Block)
	if start < 0 || start > b.g.cells() || n > int64(b.g.cells()-start) {
		return errors.New("the segment does not fit into the recovery record")
	}
	sums, err := b.mix(ctx, start, seg.Length, r)
	if err != nil {
		return err
	}
	b.members = append(b.members, Member{Segment: seg, Start: start, Sums: sums})
	return nil
}

// Remove takes a segment out again; r must give the same data it was added
// with. After an error the record is unusable and must be thrown away.
func (b *Builder) Remove(ctx context.Context, i int, r io.Reader) error {
	m := b.members[i]
	sums, err := b.mix(ctx, m.Start, m.Length, r)
	if err != nil {
		return err
	}
	for n := range sums {
		if sums[n] != m.Sums[n] {
			return fmt.Errorf("%w: %s is not what the recovery record covers", backup.ErrCorrupt, m.Name)
		}
	}
	b.members = append(b.members[:i:i], b.members[i+1:]...)
	return nil
}

// Put stores the record and describes it for the catalog. The builder can
// be used further: every change makes another record.
func (b *Builder) Put(ctx context.Context, s backend.Store, lim *runner.Limiter) (*Info, error) {
	if len(b.members) == 0 {
		return nil, errors.New("a recovery record covers at least one object")
	}
	r := &Record{Geometry: b.g, Members: b.members, ParitySums: make([]Sum, 0, b.g.Parity*b.g.Stripes)}
	for _, p := range b.parity {
		for s := 0; s < b.g.Stripes; s++ {
			r.ParitySums = append(r.ParitySums, sumOf(p[s*b.g.Block:(s+1)*b.g.Block]))
		}
	}
	head := r.encode()
	if len(head) > maxHeader {
		return nil, errors.New("the recovery record covers too much")
	}
	r.headerLen = int64(len(head))
	r.ID = ID(sha256.Sum256(head))
	parts := []io.Reader{bytes.NewReader(head)}
	for _, p := range b.parity {
		parts = append(parts, bytes.NewReader(p))
	}
	parts = append(parts, bytes.NewReader(head), bytes.NewReader(tail(r.headerLen)))
	if err := s.Put(ctx, r.ID.Name(), lim.Reader(ctx, io.MultiReader(parts...)), r.size()); err != nil {
		return nil, err
	}
	return r.info(), nil
}
