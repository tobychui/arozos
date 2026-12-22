package parity

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
)

// Extent is a run of consecutive positions. It is written as a JSON array
// [first, count].
type Extent struct {
	Start int64
	Count int64
}

// End is the position after the extent.
func (e Extent) End() int64 { return e.Start + e.Count }

// MarshalJSON writes [first, count].
func (e Extent) MarshalJSON() ([]byte, error) {
	return json.Marshal([2]int64{e.Start, e.Count})
}

// UnmarshalJSON reads [first, count].
func (e *Extent) UnmarshalJSON(b []byte) error {
	var a [2]int64
	if err := json.Unmarshal(b, &a); err != nil {
		return err
	}
	e.Start, e.Count = a[0], a[1]
	return nil
}

func (e Extent) valid() bool {
	return e.Start >= 0 && e.Count >= 1 && e.Start < maxPositions && e.Count <= maxPositions-e.Start
}

// appendExtent adds e after the extents in out, joining it to the last one
// when they touch.
func appendExtent(out []Extent, e Extent) []Extent {
	if n := len(out); n > 0 && out[n-1].End() == e.Start {
		out[n-1].Count += e.Count
		return out
	}
	return append(out, e)
}

// ranges is a set of positions: sorted extents that neither overlap nor
// touch. The zero value is empty.
type ranges []Extent

// normalize sorts and joins a list of valid extents into a set.
func normalize(es []Extent) ranges {
	if len(es) == 0 {
		return nil
	}
	s := append([]Extent(nil), es...)
	sort.Slice(s, func(i, j int) bool { return s[i].Start < s[j].Start })
	out := s[:1]
	for _, e := range s[1:] {
		last := &out[len(out)-1]
		if e.Start <= last.End() {
			if e.End() > last.End() {
				last.Count = e.End() - last.Start
			}
			continue
		}
		out = append(out, e)
	}
	return ranges(out)
}

// union returns the positions of both sets.
func (r ranges) union(o ranges) ranges {
	if len(o) == 0 {
		return r
	}
	if len(r) == 0 {
		return o
	}
	return normalize(append(append([]Extent(nil), r...), o...))
}

// has reports whether p is in the set.
func (r ranges) has(p int64) bool {
	i := sort.Search(len(r), func(i int) bool { return r[i].End() > p })
	return i < len(r) && r[i].Start <= p
}

// overlaps reports whether any position of [start, end) is in the set.
func (r ranges) overlaps(start, end int64) bool {
	i := sort.Search(len(r), func(i int) bool { return r[i].End() > start })
	return i < len(r) && r[i].Start < end
}

// clip returns the part of the set below end.
func (r ranges) clip(end int64) ranges {
	var out ranges
	for _, e := range r {
		if e.Start >= end {
			break
		}
		if e.End() > end {
			e.Count = end - e.Start
		}
		out = append(out, e)
	}
	return out
}

// total is the number of positions in the set.
func (r ranges) total() int64 {
	var n int64
	for _, e := range r {
		n += e.Count
	}
	return n
}

// errFull: a drive ran out of positions.
var errFull = errors.New("parity: a data drive has more blocks than a parity set can count")

// allocator hands out the lowest free positions of a drive. used holds the
// positions of the files that keep theirs; Take never frees anything, so
// every position below the last one taken is in use and the search goes on
// from there.
type allocator struct {
	used ranges
	i    int   // the first used extent that may lie at or after pos
	pos  int64 // every position below it is taken
}

func newAllocator(used ranges) *allocator { return &allocator{used: used} }

// take returns n free positions, the lowest there are, as extents in
// increasing order.
func (a *allocator) take(n int64) ([]Extent, error) {
	var out []Extent
	for n > 0 {
		for a.i < len(a.used) && a.used[a.i].End() <= a.pos {
			a.i++
		}
		if a.i < len(a.used) && a.used[a.i].Start <= a.pos {
			a.pos = a.used[a.i].End()
			a.i++
			continue
		}
		limit := int64(math.MaxInt64)
		if a.i < len(a.used) {
			limit = a.used[a.i].Start
		}
		k := min(n, limit-a.pos)
		if a.pos+k > maxPositions {
			return nil, errFull
		}
		out = appendExtent(out, Extent{a.pos, k})
		a.pos += k
		n -= k
	}
	return out, nil
}

func (e Extent) String() string { return fmt.Sprintf("[%d,%d]", e.Start, e.Count) }
