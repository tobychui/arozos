package parity

import (
	"context"
	"errors"

	"github.com/klauspost/reedsolomon"
)

// stripeSource reads stripes for repairs and scrubs, with the segment
// tables of the last few segments at hand.
type stripeSource struct {
	s     *Set
	c     *Content
	scans map[int]*driveScan // data drives at hand
	// rebuild is a data lane whose blocks are all taken as lost.
	rebuild int
	enc     reedsolomon.Encoder
	lanes   int
	np      int
	cacheK  []int64
	cache   map[int64][]*segMeta
	// parityLeft collects the parity blocks a repair could not compute.
	parityLeft map[int]ranges
	// track checks the files of a parity rebuild against their hashes.
	track *tracker
}

func (s *Set) newStripeSource(scans map[int]*driveScan) (*stripeSource, error) {
	lanes, np := s.lanes(), len(s.parity)
	enc, err := encoder(lanes, np)
	if err != nil {
		return nil, err
	}
	return &stripeSource{s: s, c: s.content, scans: scans, rebuild: -1, enc: enc, lanes: lanes, np: np, cache: map[int64][]*segMeta{}}, nil
}

// metas returns the tables of segment k on each parity drive, nil where a
// drive is missing or its segment cannot be read.
func (src *stripeSource) metas(ctx context.Context, k int64) []*segMeta {
	if m, ok := src.cache[k]; ok {
		return m
	}
	ms := make([]*segMeta, src.np)
	for j, d := range src.s.parity {
		if d.Tree == nil {
			continue
		}
		if m, err := readSegMeta(ctx, d.Tree, src.c, j, k); err == nil {
			ms[j] = m
		}
	}
	if len(src.cacheK) >= 4 {
		delete(src.cache, src.cacheK[0])
		src.cacheK = src.cacheK[1:]
	}
	src.cache[k] = ms
	src.cacheK = append(src.cacheK, k)
	return ms
}

// forget drops the tables of segment k, after it was written again.
func (src *stripeSource) forget(k int64) { delete(src.cache, k) }

// stripe is one stripe as read: a block per data lane, then per parity
// drive; nil where the block is lost.
type stripe struct {
	p      int64
	k      int64
	i      int
	shards [][]byte
	hashes []sum // per lane, zero for a free position
	known  bool  // the hashes come from a segment and the stripe is not dirty
	files  []*File
	blocks []int64
	// bad lists the lanes whose block is there but does not match, and
	// badParity the parity drives whose block does not.
	bad       []int
	badParity []int
	// changed lists the lanes lost because their file changed since the
	// sync, or is gone.
	changed []int
	lost    int
}

// read reads stripe p.
func (src *stripeSource) read(ctx context.Context, p int64) (*stripe, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c := src.c
	bs := c.BlockSize
	st := &stripe{
		p: p, k: p / int64(c.SegmentBlocks), i: int(p % int64(c.SegmentBlocks)),
		shards: make([][]byte, src.lanes+src.np), hashes: make([]sum, src.lanes),
		files: make([]*File, src.lanes), blocks: make([]int64, src.lanes),
	}
	ms := src.metas(ctx, st.k)
	dirty := c.dirty.has(p)
	if !dirty {
		for _, m := range ms {
			if m != nil && st.i < m.blocks {
				for l := range src.lanes {
					st.hashes[l] = m.hash(st.i, l)
				}
				st.known = true
				break
			}
		}
	}
	for l := range src.lanes {
		f, blk := c.at(l, p)
		st.files[l], st.blocks[l] = f, blk
		if f == nil {
			st.shards[l] = make([]byte, bs)
			continue
		}
		d := src.s.data[l]
		scan := src.scans[l]
		if d == nil || d.Tree == nil || scan == nil || l == src.rebuild {
			st.lost++
			continue
		}
		if f.Hash == "" || !scan.same(f) {
			st.changed = append(st.changed, l)
			st.lost++
			continue
		}
		buf := make([]byte, bs)
		if _, err := readFileBlock(ctx, d.Tree, f, blk, buf); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			st.bad = append(st.bad, l)
			st.lost++
			continue
		}
		if st.known && blockSum(buf) != st.hashes[l] {
			st.bad = append(st.bad, l)
			st.lost++
			continue
		}
		st.shards[l] = buf
	}
	for j, d := range src.s.parity {
		m := ms[j]
		if dirty || d.Tree == nil || m == nil || st.i >= m.blocks {
			st.lost++
			continue
		}
		buf := make([]byte, bs)
		if !readParityBlock(ctx, d.Tree, m, st.k, st.i, buf) {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			st.badParity = append(st.badParity, j)
			st.lost++
			continue
		}
		st.shards[src.lanes+j] = buf
	}
	return st, nil
}

var errUnsolvable = errors.New("too many blocks of the stripe are lost")

// solve computes the lost blocks of a stripe, data and parity, and checks
// the data blocks it computed against their hashes.
func (src *stripeSource) solve(st *stripe) error {
	if st.lost == 0 {
		return nil
	}
	if !st.known || st.lost > src.np {
		return errUnsolvable
	}
	lostData := map[int]bool{}
	for l := range src.lanes {
		if st.shards[l] == nil {
			lostData[l] = true
		}
	}
	if err := src.enc.Reconstruct(st.shards); err != nil {
		return err
	}
	for l := range lostData {
		if blockSum(st.shards[l]) != st.hashes[l] {
			return errUnsolvable
		}
	}
	st.lost = 0
	return nil
}

// consistent reports whether a complete stripe's parity matches its data.
func (src *stripeSource) consistent(st *stripe) bool {
	ok, err := src.enc.Verify(st.shards)
	return err == nil && ok
}
