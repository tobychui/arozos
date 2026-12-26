package recovery

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
)

// Dir is the folder of the records, below the location's root.
const Dir = backup.MetaDir + "/recovery/"

// recordExt ends the name of every record.
const recordExt = ".rec"

// Limits of what a reader accepts.
const (
	MinBlock   = 4 << 10
	MaxBlock   = 1 << 20
	maxShards  = 255     // data lanes and parity blocks of a stripe together
	maxStripes = 1 << 20 //
	maxHeader  = 64 << 20
	maxObject  = 1 << 60 // size of an object
	maxName    = 32 << 10
)

const (
	headerMagic = "ABRR\x01"
	tailMagic   = "ABRE"
	headerFixed = len(headerMagic) + 4 + 4 + 2 + 2 + 4 + 4
	memberFixed = 4 + 8 + 8 + 8 + sha256.Size + 2
	tailSize    = 4 + len(tailMagic)
	sumSize     = 16
)

// ID names a record: the SHA-256 of its header.
type ID [sha256.Size]byte

// String writes the id in hex.
func (id ID) String() string { return hex.EncodeToString(id[:]) }

// Short returns the first 8 hex digits, for people.
func (id ID) Short() string { return id.String()[:8] }

// Name returns the object name of a record.
func (id ID) Name() string { return Dir + id.String() + recordExt }

// parseName reads the id out of a record's object name.
func parseName(name string) (ID, bool) {
	var id ID
	s, ok := strings.CutPrefix(name, Dir)
	if !ok {
		return id, false
	}
	if s, ok = strings.CutSuffix(s, recordExt); !ok || len(s) != 2*sha256.Size || strings.ToLower(s) != s {
		return id, false
	}
	_, err := hex.Decode(id[:], []byte(s))
	return id, err == nil
}

// Sum is the checksum of one block: the first 16 bytes of the SHA-256 of
// its bytes, zero padding included.
type Sum [sumSize]byte

func sumOf(block []byte) Sum {
	h := sha256.Sum256(block)
	return Sum(h[:sumSize])
}

// Geometry is the shape of a record.
type Geometry struct {
	Block   int // bytes in a block, a power of two
	Data    int // data lanes
	Parity  int // parity blocks of each stripe
	Stripes int // blocks in a lane
}

func (g Geometry) validate() error {
	switch {
	case g.Block < MinBlock || g.Block > MaxBlock || g.Block&(g.Block-1) != 0:
		return fmt.Errorf("%w: recovery record with blocks of %d bytes", backup.ErrCorrupt, g.Block)
	case g.Data < 1 || g.Parity < 1 || g.Data+g.Parity > maxShards:
		return fmt.Errorf("%w: recovery record with %d data lanes and %d parity blocks", backup.ErrCorrupt, g.Data, g.Parity)
	case g.Stripes < 1 || g.Stripes > maxStripes:
		return fmt.Errorf("%w: recovery record with %d stripes", backup.ErrCorrupt, g.Stripes)
	}
	return nil
}

// cells is how many blocks of data fit.
func (g Geometry) cells() int { return g.Data * g.Stripes }

// parityBytes is the size of the parity.
func (g Geometry) parityBytes() int64 {
	return int64(g.Parity) * int64(g.Stripes) * int64(g.Block)
}

// How much parity a job may ask for, in percent of the data.
const (
	DefaultPercent = 10
	MinPercent     = 5
	MaxPercent     = 50
)

// ValidPercent reports whether a job may ask for p percent of parity; 0
// turns recovery records off.
func ValidPercent(p int) bool { return p == 0 || p >= MinPercent && p <= MaxPercent }

// Lanes is how many data lanes make parity blocks per stripe cost percent
// of the data; 0 takes DefaultPercent.
func Lanes(parity, percent int) int {
	if percent <= 0 {
		percent = DefaultPercent
	}
	return max(1, min((100*parity+percent/2)/percent, maxShards-parity))
}

// Blocks is how many blocks of the given size hold length bytes.
func Blocks(length int64, block int) int64 {
	return (length + int64(block) - 1) / int64(block)
}

// Segment is the part of an object that one record covers: usually all of
// it, or one slice of a large object.
type Segment struct {
	Name   string            // the object, from the location's root
	Size   int64             // of the whole object
	Hash   [sha256.Size]byte // of the whole object
	Offset int64             // where the covered part starts
	Length int64             // of the covered part, at least 1
}

// Whole returns the segment that covers all of an object.
func Whole(name string, size int64, hash [sha256.Size]byte) Segment {
	return Segment{Name: name, Size: size, Hash: hash, Length: size}
}

// Slice returns the segments that cover an object in slices of max bytes.
func Slice(name string, size int64, hash [sha256.Size]byte, max int64) []Segment {
	var out []Segment
	for off := int64(0); off < size; off += max {
		out = append(out, Segment{Name: name, Size: size, Hash: hash, Offset: off, Length: min(max, size-off)})
	}
	return out
}

// Key identifies a segment in a Catalog.
type Key [16]byte

// Key returns the segment's key: two segments have the same key only when
// every field is the same.
func (s Segment) Key() Key {
	b := make([]byte, 0, len(s.Name)+1+3*8+len(s.Hash))
	b = append(b, s.Name...)
	b = append(b, 0)
	b = binary.LittleEndian.AppendUint64(b, uint64(s.Size))
	b = binary.LittleEndian.AppendUint64(b, uint64(s.Offset))
	b = binary.LittleEndian.AppendUint64(b, uint64(s.Length))
	b = append(b, s.Hash[:]...)
	h := sha256.Sum256(b)
	return Key(h[:16])
}

func (s Segment) validate() error {
	if err := backend.ValidName(s.Name); err != nil || len(s.Name) > maxName {
		return fmt.Errorf("%w: recovery record of an object with a name that is not allowed", backup.ErrCorrupt)
	}
	if s.Size < 1 || s.Size > maxObject || s.Length < 1 || s.Length > s.Size || s.Offset < 0 || s.Offset > s.Size-s.Length {
		return fmt.Errorf("%w: recovery record of %q covers %d bytes at %d of %d", backup.ErrCorrupt, s.Name, s.Length, s.Offset, s.Size)
	}
	return nil
}

// Member is a segment and where its blocks are. Block i of it is at cell
// Start+i: cells are counted along the lanes, so cell c is in lane
// c / Stripes at stripe c % Stripes.
type Member struct {
	Segment
	Start int
	Sums  []Sum // one per block
}

// Record is the header of a recovery record: what it covers and the
// checksum of every block.
type Record struct {
	ID ID
	Geometry
	Members []Member
	// ParitySums has Stripes checksums for each parity shard in turn.
	ParitySums []Sum

	headerLen int64
}

// encode returns the header.
func (r *Record) encode() []byte {
	n := headerFixed + len(r.ParitySums)*sumSize
	for i := range r.Members {
		n += memberFixed + len(r.Members[i].Name) + len(r.Members[i].Sums)*sumSize
	}
	le := binary.LittleEndian
	b := make([]byte, 0, n)
	b = append(b, headerMagic...)
	b = le.AppendUint32(b, uint32(n))
	b = le.AppendUint32(b, uint32(r.Block))
	b = le.AppendUint16(b, uint16(r.Data))
	b = le.AppendUint16(b, uint16(r.Parity))
	b = le.AppendUint32(b, uint32(r.Stripes))
	b = le.AppendUint32(b, uint32(len(r.Members)))
	for i := range r.Members {
		m := &r.Members[i]
		b = le.AppendUint32(b, uint32(m.Start))
		b = le.AppendUint64(b, uint64(m.Size))
		b = le.AppendUint64(b, uint64(m.Offset))
		b = le.AppendUint64(b, uint64(m.Length))
		b = append(b, m.Hash[:]...)
		b = le.AppendUint16(b, uint16(len(m.Name)))
		b = append(b, m.Name...)
	}
	for i := range r.Members {
		for _, s := range r.Members[i].Sums {
			b = append(b, s[:]...)
		}
	}
	for _, s := range r.ParitySums {
		b = append(b, s[:]...)
	}
	return b
}

func tail(headerLen int64) []byte {
	b := binary.LittleEndian.AppendUint32(nil, uint32(headerLen))
	return append(b, tailMagic...)
}

// decode reads a header. Every length is checked before it is used.
func decode(b []byte) (*Record, error) {
	bad := func(format string, args ...any) (*Record, error) {
		return nil, fmt.Errorf("%w: recovery record: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
	}
	if len(b) < headerFixed || string(b[:len(headerMagic)]) != headerMagic {
		if len(b) >= 5 && string(b[:4]) == headerMagic[:4] {
			return nil, fmt.Errorf("%w: recovery record version %d", backup.ErrFormatTooNew, b[4])
		}
		return bad("no magic")
	}
	le := binary.LittleEndian
	p := len(headerMagic)
	if uint64(le.Uint32(b[p:])) != uint64(len(b)) {
		return bad("its header has %d bytes instead of %d", len(b), le.Uint32(b[p:]))
	}
	// Values above the limits are refused before they become an int, which
	// has 32 bits on some systems.
	block, stripes := le.Uint32(b[p+4:]), le.Uint32(b[p+12:])
	if block > MaxBlock || stripes > maxStripes {
		return bad("%d stripes of %d bytes", stripes, block)
	}
	r := &Record{Geometry: Geometry{
		Block: int(block), Data: int(le.Uint16(b[p+8:])), Parity: int(le.Uint16(b[p+10:])), Stripes: int(stripes),
	}, headerLen: int64(len(b))}
	if err := r.validate(); err != nil {
		return nil, err
	}
	count := int64(le.Uint32(b[p+16:]))
	p = headerFixed
	if count < 1 || count > int64(len(b)-p)/int64(memberFixed) || count > int64(r.cells()) {
		return bad("%d objects", count)
	}
	r.Members = make([]Member, count)
	sums := int64(0)
	for i := range r.Members {
		if len(b)-p < memberFixed {
			return bad("cut short in object %d", i)
		}
		m := &r.Members[i]
		start, size, off, length := le.Uint32(b[p:]), le.Uint64(b[p+4:]), le.Uint64(b[p+12:]), le.Uint64(b[p+20:])
		if size > maxObject || off > maxObject || length > maxObject || start > uint32(r.cells()) {
			return bad("object %d is out of range", i)
		}
		m.Start, m.Size, m.Offset, m.Length = int(start), int64(size), int64(off), int64(length)
		copy(m.Hash[:], b[p+28:])
		n := int(le.Uint16(b[p+28+sha256.Size:]))
		p += memberFixed
		if len(b)-p < n {
			return bad("cut short in the name of object %d", i)
		}
		m.Name = string(b[p : p+n])
		p += n
		if err := m.Segment.validate(); err != nil {
			return nil, err
		}
		blocks := Blocks(m.Length, r.Block)
		if blocks > int64(r.cells()-m.Start) {
			return bad("object %d does not fit", i)
		}
		sums += blocks
	}
	parity := int64(r.Parity) * int64(r.Stripes)
	if (sums+parity)*sumSize != int64(len(b)-p) {
		return bad("%d checksums in %d bytes", sums+parity, len(b)-p)
	}
	take := func(n int64) []Sum {
		out := make([]Sum, n)
		for i := range out {
			copy(out[i][:], b[p:])
			p += sumSize
		}
		return out
	}
	for i := range r.Members {
		r.Members[i].Sums = take(Blocks(r.Members[i].Length, r.Block))
	}
	r.ParitySums = take(parity)
	order := r.byStart()
	for i := 1; i < len(order); i++ {
		prev := &r.Members[order[i-1]]
		if prev.Start+len(prev.Sums) > r.Members[order[i]].Start {
			return bad("two objects share a block")
		}
	}
	return r, nil
}

// byStart returns the members' indexes in the order of their cells.
func (r *Record) byStart() []int {
	order := make([]int, len(r.Members))
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool { return r.Members[order[a]].Start < r.Members[order[b]].Start })
	return order
}

// Find returns the index of the member that covers a segment, or -1.
func (r *Record) Find(s Segment) int {
	for i := range r.Members {
		if r.Members[i].Segment == s {
			return i
		}
	}
	return -1
}

// size is how many bytes the record takes in the store.
func (r *Record) size() int64 {
	return 2*r.headerLen + r.parityBytes() + int64(tailSize)
}

func readRange(ctx context.Context, s backend.Store, name string, off, length int64) ([]byte, error) {
	rc, err := s.Get(ctx, name, off, length)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b := make([]byte, length)
	if _, err := io.ReadFull(backend.ContextReader(ctx, rc), b); err != nil {
		return nil, err
	}
	return b, nil
}

// headGuess is how much of a record the first read asks for: the whole
// header of most records.
const headGuess = 128 << 10

// Read reads the header of a record, from the copy at its start or else the
// one at its end. A record with both damaged gives backup.ErrCorrupt.
func Read(ctx context.Context, s backend.Store, id ID) (*Record, error) {
	info, err := s.Stat(ctx, id.Name())
	if err != nil {
		return nil, err
	}
	if info.Size < int64(2*headerFixed+tailSize) {
		return nil, fmt.Errorf("%w: recovery record %s has %d bytes", backup.ErrCorrupt, id.Short(), info.Size)
	}
	r, err := readHead(ctx, s, id, info.Size)
	if err == nil || ctx.Err() != nil || errors.Is(err, backup.ErrFormatTooNew) {
		return r, err
	}
	if r, terr := readTail(ctx, s, id, info.Size); terr == nil {
		return r, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return nil, err
}

func readHead(ctx context.Context, s backend.Store, id ID, size int64) (*Record, error) {
	head, err := readRange(ctx, s, id.Name(), 0, min(size, headGuess))
	if err != nil {
		return nil, err
	}
	if string(head[:4]) != headerMagic[:4] {
		return nil, fmt.Errorf("%w: recovery record %s has no magic", backup.ErrCorrupt, id.Short())
	}
	n := int64(binary.LittleEndian.Uint32(head[len(headerMagic):]))
	if n < int64(headerFixed) || n > maxHeader || n > size {
		return nil, fmt.Errorf("%w: recovery record %s has a header of %d bytes", backup.ErrCorrupt, id.Short(), n)
	}
	if n > int64(len(head)) {
		rest, err := readRange(ctx, s, id.Name(), int64(len(head)), n-int64(len(head)))
		if err != nil {
			return nil, err
		}
		head = append(head, rest...)
	}
	return checked(head[:n], id)
}

func readTail(ctx context.Context, s backend.Store, id ID, size int64) (*Record, error) {
	t, err := readRange(ctx, s, id.Name(), size-int64(tailSize), int64(tailSize))
	if err != nil {
		return nil, err
	}
	n := int64(binary.LittleEndian.Uint32(t))
	if string(t[4:]) != tailMagic || n < int64(headerFixed) || n > maxHeader || n > size-int64(tailSize) {
		return nil, fmt.Errorf("%w: recovery record %s has no end", backup.ErrCorrupt, id.Short())
	}
	b, err := readRange(ctx, s, id.Name(), size-int64(tailSize)-n, n)
	if err != nil {
		return nil, err
	}
	return checked(b, id)
}

// checked decodes a header whose hash is the record's name.
func checked(b []byte, id ID) (*Record, error) {
	if ID(sha256.Sum256(b)) != id {
		return nil, fmt.Errorf("%w: the header of recovery record %s does not match its name", backup.ErrCorrupt, id.Short())
	}
	r, err := decode(b)
	if err != nil {
		return nil, err
	}
	r.ID = id
	return r, nil
}

// Verify reads all of a record and reports damage to it: to either copy of
// its header or to any parity block.
func (r *Record) Verify(ctx context.Context, s backend.Store) error {
	damaged := func(what string) error {
		return fmt.Errorf("%w: %s of recovery record %s", backup.ErrCorrupt, what, r.ID.Short())
	}
	rc, err := s.Get(ctx, r.ID.Name(), 0, -1)
	if err != nil {
		return err
	}
	defer rc.Close()
	in := backend.ContextReader(ctx, rc)
	head := r.encode()
	buf := make([]byte, len(head))
	if _, err := io.ReadFull(in, buf); err != nil {
		return err
	}
	if string(buf) != string(head) {
		return damaged("the first header")
	}
	block := make([]byte, r.Block)
	for _, want := range r.ParitySums {
		if _, err := io.ReadFull(in, block); err != nil {
			return err
		}
		if sumOf(block) != want {
			return damaged("a block")
		}
	}
	end := make([]byte, len(head)+tailSize+1)
	n, err := io.ReadFull(in, end)
	if err != nil && err != io.ErrUnexpectedEOF {
		return err
	}
	if n != len(head)+tailSize || string(end[:len(head)]) != string(head) || string(end[len(head):n]) != string(tail(int64(len(head)))) {
		return damaged("the second header")
	}
	return nil
}
