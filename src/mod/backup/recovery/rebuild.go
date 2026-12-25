package recovery

import (
	"context"
	"errors"
	"io"
	"sort"

	"imuslab.com/arozos/mod/backup/backend"
)

// Patch is a piece of an object, rebuilt.
type Patch struct {
	Offset int64
	Data   []byte
}

// readBatch is how many bytes of each lane are read at a time.
const readBatch = 1 << 20

// readBlocks reads blocks [from, from+n) of a member into buf, padded with
// zeros, and says which of them match their checksum. Only a canceled
// context gives an error: a block that cannot be read is a damaged one.
func (r *Record) readBlocks(ctx context.Context, s backend.Store, m *Member, from, n int, buf []byte, good []bool) error {
	read := func(from, n int, buf []byte) error {
		off := int64(from) * int64(r.Block)
		length := min(int64(n)*int64(r.Block), m.Length-off)
		clear(buf[length:])
		rc, err := s.Get(ctx, m.Name, m.Offset+off, length)
		if err != nil {
			return err
		}
		defer rc.Close()
		_, err = io.ReadFull(backend.ContextReader(ctx, rc), buf[:length])
		return err
	}
	check := func(i int) bool { return sumOf(buf[i*r.Block:(i+1)*r.Block]) == m.Sums[from+i] }
	err := read(from, n, buf[:n*r.Block])
	if cerr := ctx.Err(); cerr != nil {
		return cerr
	}
	if err == nil {
		for i := 0; i < n; i++ {
			good[i] = check(i)
		}
		return nil
	}
	clear(good[:n])
	if errors.Is(err, backend.ErrNotExist) {
		return nil
	}
	// A bad sector or a file cut short: the other blocks are still there.
	for i := 0; i < n; i++ {
		err := read(from+i, 1, buf[i*r.Block:(i+1)*r.Block])
		if cerr := ctx.Err(); cerr != nil {
			return cerr
		}
		good[i] = err == nil && check(i)
	}
	return nil
}

// readParity is readBlocks for the parity of a record.
func (r *Record) readParity(ctx context.Context, s backend.Store, shard, from, n int, buf []byte, good []bool) error {
	read := func(from, n int, buf []byte) error {
		off := r.headerLen + int64(shard*r.Stripes+from)*int64(r.Block)
		rc, err := s.Get(ctx, r.ID.Name(), off, int64(n)*int64(r.Block))
		if err != nil {
			return err
		}
		defer rc.Close()
		_, err = io.ReadFull(backend.ContextReader(ctx, rc), buf)
		return err
	}
	check := func(i int) bool {
		return sumOf(buf[i*r.Block:(i+1)*r.Block]) == r.ParitySums[shard*r.Stripes+from+i]
	}
	err := read(from, n, buf[:n*r.Block])
	for i := 0; i < n; i++ {
		if cerr := ctx.Err(); cerr != nil {
			return cerr
		}
		if err != nil && read(from+i, 1, buf[i*r.Block:(i+1)*r.Block]) != nil {
			good[i] = false
			continue
		}
		good[i] = check(i)
	}
	return nil
}

// Rebuild reads the blocks of member i and rebuilds the damaged ones. It
// returns them, and how many could not be rebuilt because their stripe lost
// more blocks than it has parity. A member without damage gives no patch.
func (r *Record) Rebuild(ctx context.Context, s backend.Store, i int) (patches []Patch, lost int, err error) {
	m := &r.Members[i]
	batch := max(1, readBatch/r.Block)
	buf := make([]byte, batch*r.Block)
	good := make([]bool, batch)
	var bad []int // blocks of the member
	for from := 0; from < len(m.Sums); from += batch {
		n := min(batch, len(m.Sums)-from)
		if err := r.readBlocks(ctx, s, m, from, n, buf, good); err != nil {
			return nil, 0, err
		}
		for k := 0; k < n; k++ {
			if !good[k] {
				bad = append(bad, from+k)
			}
		}
	}
	if len(bad) == 0 {
		return nil, 0, nil
	}
	// The stripes to rebuild, and the damaged blocks in each.
	inStripe := map[int][]int{}
	var stripes []int
	for _, b := range bad {
		st := (m.Start + b) % r.Stripes
		if inStripe[st] == nil {
			stripes = append(stripes, st)
		}
		inStripe[st] = append(inStripe[st], b)
	}
	sort.Ints(stripes)
	g, err := r.newGrid(batch)
	if err != nil {
		return nil, 0, err
	}
	for len(stripes) > 0 {
		n := 1
		for n < len(stripes) && n < batch && stripes[n] == stripes[0]+n {
			n++
		}
		if err := g.load(ctx, s, stripes[0], n); err != nil {
			return nil, 0, err
		}
		for k := 0; k < n; k++ {
			blocks := inStripe[stripes[k]]
			want := make([]int, len(blocks))
			for x, b := range blocks {
				want[x] = (m.Start + b) / r.Stripes
			}
			out, ok := g.solve(k, want)
			for x, b := range blocks {
				if !ok || sumOf(out[x]) != m.Sums[b] {
					lost++
					continue
				}
				off := int64(b) * int64(r.Block)
				data := out[x][:min(int64(r.Block), m.Length-off)]
				patches = append(patches, Patch{Offset: m.Offset + off, Data: append([]byte(nil), data...)})
			}
		}
		stripes = stripes[n:]
	}
	sort.Slice(patches, func(a, b int) bool { return patches[a].Offset < patches[b].Offset })
	return patches, lost, nil
}

// grid holds some stripes of a record: the blocks of every lane and as much
// parity as it takes to make up for the damaged ones.
type grid struct {
	r      *Record
	order  []int // members by cell
	shards [][]byte
	good   [][]bool
}

func (r *Record) newGrid(batch int) (*grid, error) {
	g := &grid{r: r, order: r.byStart(), shards: make([][]byte, r.Data+r.Parity), good: make([][]bool, r.Data+r.Parity)}
	batch = min(batch, r.Stripes)
	for i := range g.shards {
		g.shards[i] = make([]byte, batch*r.Block)
		g.good[i] = make([]bool, batch)
	}
	_, err := encoder(r.Data, r.Parity)
	return g, err
}

// load reads stripes [from, from+n).
func (g *grid) load(ctx context.Context, s backend.Store, from, n int) error {
	r := g.r
	for lane := 0; lane < r.Data; lane++ {
		buf, good := g.shards[lane][:n*r.Block], g.good[lane][:n]
		// Cells that hold nothing are zeros, and always good.
		clear(buf)
		for i := range good {
			good[i] = true
		}
		first, end := lane*r.Stripes+from, lane*r.Stripes+from+n
		at := sort.Search(len(g.order), func(i int) bool {
			m := &r.Members[g.order[i]]
			return m.Start+len(m.Sums) > first
		})
		for ; at < len(g.order); at++ {
			m := &r.Members[g.order[at]]
			if m.Start >= end {
				break
			}
			a, b := max(m.Start, first), min(m.Start+len(m.Sums), end)
			k := a - first
			if err := r.readBlocks(ctx, s, m, a-m.Start, b-a, buf[k*r.Block:(k+b-a)*r.Block], good[k:k+b-a]); err != nil {
				return err
			}
		}
	}
	// Read parity until every stripe has enough blocks, or none is left.
	have := make([]int, n)
	for lane := 0; lane < r.Data; lane++ {
		for k := 0; k < n; k++ {
			if g.good[lane][k] {
				have[k]++
			}
		}
	}
	for j := 0; j < r.Parity; j++ {
		shard := r.Data + j
		clear(g.good[shard])
		enough := true
		for k := 0; k < n; k++ {
			enough = enough && have[k] >= r.Data
		}
		if enough {
			continue
		}
		if err := r.readParity(ctx, s, j, from, n, g.shards[shard], g.good[shard]); err != nil {
			return err
		}
		for k := 0; k < n; k++ {
			if g.good[shard][k] {
				have[k]++
			}
		}
	}
	return nil
}

// solve rebuilds the blocks of some lanes in the k-th stripe loaded.
func (g *grid) solve(k int, lanes []int) ([][]byte, bool) {
	r := g.r
	enc, err := encoder(r.Data, r.Parity)
	if err != nil {
		return nil, false
	}
	shards := make([][]byte, len(g.shards))
	for i := range shards {
		if g.good[i][k] {
			shards[i] = g.shards[i][k*r.Block : (k+1)*r.Block]
		}
	}
	need := make([]bool, r.Data)
	for _, l := range lanes {
		need[l] = true
	}
	if err := enc.ReconstructSome(shards, need); err != nil {
		return nil, false
	}
	out := make([][]byte, len(lanes))
	for i, l := range lanes {
		if len(shards[l]) != r.Block {
			return nil, false
		}
		out[i] = shards[l]
	}
	return out, true
}
