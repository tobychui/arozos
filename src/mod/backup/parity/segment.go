package parity

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
)

const (
	segMagic    = "ABPS"
	segVersion  = 1
	trailerSize = 80
	trailerSum  = trailerSize - sha256.Size
)

// segmentName is the object of segment k (FORMAT.md 6.3.4).
func segmentName(k int64) string {
	return fmt.Sprintf("%s/%04x/%08x.seg", segmentDir, k>>10, k)
}

// segMeta is what a segment says about itself: the sums of its parity
// blocks and the hashes of the data blocks of its stripes.
type segMeta struct {
	parity     int
	lanes      int
	blockSize  int
	first      int64
	blocks     int
	set        [16]byte
	generation int64
	sums       []sum
	hashes     []sum // blocks × lanes
}

// hash is the hash of lane c's block at stripe i, zero for a free position.
func (m *segMeta) hash(i, c int) sum {
	if c >= m.lanes {
		return sum{}
	}
	return m.hashes[i*m.lanes+c]
}

func (m *segMeta) size() int64 {
	return int64(m.blocks)*int64(m.blockSize) + int64(m.blocks)*sumSize*int64(1+m.lanes) + trailerSize
}

func (m *segMeta) tables() int64 { return int64(m.blocks) * int64(m.blockSize) }

var errSegment = errors.New("damaged parity segment")

// readSegMeta reads segment k of parity drive j and checks it belongs to
// the set as the content file describes it.
func readSegMeta(ctx context.Context, s backend.Store, c *Content, j int, k int64) (*segMeta, error) {
	name := segmentName(k)
	info, err := s.Stat(ctx, name)
	if err != nil {
		return nil, err
	}
	if info.Size < trailerSize {
		return nil, fmt.Errorf("%w %s: too small", errSegment, name)
	}
	t, err := readRange(ctx, s, name, info.Size-trailerSize, trailerSize)
	if err != nil {
		return nil, err
	}
	m, err := parseTrailer(t)
	if err != nil {
		return nil, fmt.Errorf("%w %s: %v", errSegment, name, err)
	}
	set, _ := hex.DecodeString(c.Set)
	switch {
	case m.parity != j, m.blockSize != c.BlockSize, !bytes.Equal(m.set[:], set),
		m.first != k*int64(c.SegmentBlocks), m.blocks > c.SegmentBlocks, m.lanes > c.lanes():
		return nil, fmt.Errorf("%w %s: belongs to another set or drive", errSegment, name)
	case m.size() != info.Size:
		return nil, fmt.Errorf("%w %s: wrong size", errSegment, name)
	}
	tab, err := readRange(ctx, s, name, m.tables(), info.Size-trailerSize-m.tables())
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	h.Write(tab)
	h.Write(t[:trailerSum])
	if !bytes.Equal(h.Sum(nil), t[trailerSum:]) {
		return nil, fmt.Errorf("%w %s: checksum", errSegment, name)
	}
	m.sums = make([]sum, m.blocks)
	for i := range m.sums {
		copy(m.sums[i][:], tab[i*sumSize:])
	}
	tab = tab[m.blocks*sumSize:]
	m.hashes = make([]sum, m.blocks*m.lanes)
	for i := range m.hashes {
		copy(m.hashes[i][:], tab[i*sumSize:])
	}
	return m, nil
}

func parseTrailer(t []byte) (*segMeta, error) {
	if len(t) != trailerSize || string(t[:4]) != segMagic {
		return nil, errors.New("no trailer")
	}
	if t[4] != segVersion {
		return nil, fmt.Errorf("version %d", t[4])
	}
	m := &segMeta{
		parity:     int(t[5]),
		lanes:      int(binary.LittleEndian.Uint16(t[6:])),
		blockSize:  int(binary.LittleEndian.Uint32(t[8:])),
		first:      int64(binary.LittleEndian.Uint64(t[12:]) & (1<<62 - 1)),
		blocks:     int(binary.LittleEndian.Uint32(t[20:]) & (1<<24 - 1)),
		generation: int64(binary.LittleEndian.Uint64(t[40:]) & (1<<62 - 1)),
	}
	copy(m.set[:], t[24:40])
	if binary.LittleEndian.Uint64(t[12:]) >= uint64(maxPositions) {
		return nil, errors.New("first position")
	}
	if m.parity >= MaxParityDrives || m.lanes < 1 || m.lanes > MaxDataDrives ||
		!validBlockSize(m.blockSize) || m.blocks < 1 || m.blocks > MaxSegmentBlocks ||
		binary.LittleEndian.Uint32(t[20:]) > MaxSegmentBlocks {
		return nil, errors.New("fields")
	}
	return m, nil
}

func (m *segMeta) trailer() []byte {
	t := make([]byte, trailerSum, trailerSize)
	copy(t, segMagic)
	t[4] = segVersion
	t[5] = byte(m.parity)
	binary.LittleEndian.PutUint16(t[6:], uint16(m.lanes))
	binary.LittleEndian.PutUint32(t[8:], uint32(m.blockSize))
	binary.LittleEndian.PutUint64(t[12:], uint64(m.first))
	binary.LittleEndian.PutUint32(t[20:], uint32(m.blocks))
	copy(t[24:40], m.set[:])
	binary.LittleEndian.PutUint64(t[40:], uint64(m.generation))
	return t
}

// readRange reads n bytes at off of an object.
func readRange(ctx context.Context, s backend.Store, name string, off, n int64) ([]byte, error) {
	if n < 0 || n > 1<<30 {
		return nil, fmt.Errorf("%w %s: range", errSegment, name)
	}
	rc, err := s.Get(ctx, name, off, n)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b := make([]byte, n)
	if _, err := io.ReadFull(rc, b); err != nil {
		return nil, err
	}
	return b, nil
}

// readParityBlock reads parity block i of a segment into b and checks it.
func readParityBlock(ctx context.Context, s backend.Store, m *segMeta, k int64, i int, b []byte) bool {
	rc, err := s.Get(ctx, segmentName(k), int64(i)*int64(m.blockSize), int64(m.blockSize))
	if err != nil {
		return false
	}
	defer rc.Close()
	if _, err := io.ReadFull(rc, b); err != nil {
		return false
	}
	return blockSum(b) == m.sums[i]
}

// segWriter streams a new segment to a parity drive: the blocks as they
// are computed, then the sums, hashes and trailer.
type segWriter struct {
	meta *segMeta
	pw   *io.PipeWriter
	done chan error
	n    int
}

func newSegWriter(ctx context.Context, s backend.Store, k int64, meta *segMeta, lim *runner.Limiter) *segWriter {
	pr, pw := io.Pipe()
	w := &segWriter{meta: meta, pw: pw, done: make(chan error, 1)}
	meta.sums = make([]sum, 0, meta.blocks)
	meta.hashes = make([]sum, 0, meta.blocks*meta.lanes)
	name := segmentName(k)
	go func() {
		err := s.Put(ctx, name, lim.Reader(ctx, pr), meta.size())
		pr.CloseWithError(err)
		w.done <- err
	}()
	return w
}

// write adds the parity block of the next stripe and the hashes of its
// data blocks.
func (w *segWriter) write(block []byte, hashes []sum) error {
	if _, err := w.pw.Write(block); err != nil {
		return err
	}
	w.meta.sums = append(w.meta.sums, blockSum(block))
	w.meta.hashes = append(w.meta.hashes, hashes...)
	w.n++
	return nil
}

// writeBad adds a parity block that could not be computed, with a zero
// sum, so that it stays damaged for every reader.
func (w *segWriter) writeBad(block []byte, hashes []sum) error {
	if _, err := w.pw.Write(block); err != nil {
		return err
	}
	w.meta.sums = append(w.meta.sums, sum{})
	w.meta.hashes = append(w.meta.hashes, hashes...)
	w.n++
	return nil
}

// close writes the tables and the trailer and waits for the object.
func (w *segWriter) close() error {
	if w.n != w.meta.blocks {
		w.abort(errors.New("segment incomplete"))
		return <-w.done
	}
	var tab bytes.Buffer
	for _, s := range w.meta.sums {
		tab.Write(s[:])
	}
	for _, s := range w.meta.hashes {
		tab.Write(s[:])
	}
	t := w.meta.trailer()
	h := sha256.New()
	h.Write(tab.Bytes())
	h.Write(t)
	t = h.Sum(t)
	tab.Write(t)
	if _, err := w.pw.Write(tab.Bytes()); err != nil {
		return <-w.done
	}
	w.pw.Close()
	return <-w.done
}

// abort stops the write; the old segment, if any, stays.
func (w *segWriter) abort(err error) {
	w.pw.CloseWithError(err)
}
