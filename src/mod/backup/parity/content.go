package parity

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/scan"
)

// Names of a set's objects on each drive (FORMAT.md 6.3).
const (
	parityDir   = backup.MetaDir + "/parity"
	ContentName = parityDir + "/content.gz"
	journalName = parityDir + "/sync.json"
	scrubName   = parityDir + "/scrub.json"
	rebuildName = parityDir + "/rebuild.json"
	// writeTestName is written and deleted after a file could not be written.
	writeTestName = parityDir + "/write-test"
	segmentDir    = parityDir + "/segments"
)

// Limits of what a reader accepts.
const (
	maxLine     = 16 << 20 // one line of the content file
	maxFiles    = 1 << 28
	maxLabel    = 200
	maxSmallObj = 64 << 20 // sync.json, scrub.json
)

// DriveInfo names a drive of a set in the content file.
type DriveInfo struct {
	Index int    `json:"index"`
	Label string `json:"label,omitempty"`
}

// header is the first line of the content file.
type header struct {
	Set           string      `json:"set"`
	Generation    int64       `json:"generation"`
	Synced        time.Time   `json:"synced,omitzero"`
	BlockSize     int         `json:"blockSize"`
	SegmentBlocks int         `json:"segmentBlocks"`
	Code          string      `json:"code"`
	Data          []DriveInfo `json:"data"`
	Parity        []DriveInfo `json:"parity"`
	Positions     int64       `json:"positions"`
	Exclude       []string    `json:"exclude,omitempty"`
	Dirty         []Extent    `json:"dirty,omitempty"`
}

// File is a protected file of a data drive.
type File struct {
	Drive   int       `json:"d"`
	Path    string    `json:"p"`
	Size    int64     `json:"s"`
	ModTime time.Time `json:"t"`
	// Hash is the SHA-256 of the file in hex; "" when the sync could not
	// read it in one state, in which case its positions are dirty.
	Hash    string   `json:"h"`
	Extents []Extent `json:"x,omitempty"`
}

// Blocks is the number of positions the file has.
func (f *File) Blocks(block int) int64 { return blocksOf(f.Size, block) }

type trailer struct {
	End   bool   `json:"end"`
	Files int64  `json:"files"`
	Sum   string `json:"sum"`
}

// piece is an extent of a file, as the position index holds it.
type piece struct {
	Extent
	file  *File
	block int64 // the file's block at Start
}

// Content is a parsed content file.
type Content struct {
	header
	files []*File
	// byPath finds a file by drive and path, pieces the file at a position.
	byPath map[int]map[string]*File
	pieces map[int][]piece
	dirty  ranges
}

var errContent = fmt.Errorf("%w: parity content file", backup.ErrCorrupt)

func contentErr(format string, args ...any) error {
	return fmt.Errorf("%w: %s", errContent, fmt.Sprintf(format, args...))
}

func validHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for _, c := range []byte(s) {
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func validLabel(s string) bool {
	if len(s) > maxLabel {
		return false
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// inMeta reports whether a path lies in the set's own folder.
func inMeta(p string) bool {
	return p == backup.MetaDir || strings.HasPrefix(p, backup.MetaDir+"/")
}

func (h *header) validate() error {
	switch {
	case !validHex(h.Set, 32):
		return contentErr("set id %q", h.Set)
	case h.Generation < 1:
		return contentErr("generation %d", h.Generation)
	case !validBlockSize(h.BlockSize):
		return contentErr("block size %d", h.BlockSize)
	case h.SegmentBlocks < 1 || h.SegmentBlocks > MaxSegmentBlocks:
		return contentErr("%d blocks per segment", h.SegmentBlocks)
	case h.Code != codeRAID6:
		return contentErr("unknown code %q", h.Code)
	case len(h.Data) < 1 || len(h.Data) > MaxDataDrives:
		return contentErr("%d data drives", len(h.Data))
	case len(h.Parity) < 1 || len(h.Parity) > MaxParityDrives:
		return contentErr("%d parity drives", len(h.Parity))
	case h.Positions < 0 || h.Positions > maxPositions:
		return contentErr("%d positions", h.Positions)
	}
	seen := map[int]bool{}
	for _, d := range h.Data {
		if d.Index < 0 || d.Index >= MaxDataDrives || seen[d.Index] || !validLabel(d.Label) {
			return contentErr("data drive %d", d.Index)
		}
		seen[d.Index] = true
	}
	for i, d := range h.Parity {
		if d.Index != i || !validLabel(d.Label) {
			return contentErr("parity drive %d", d.Index)
		}
	}
	if _, err := scan.NewFilter(h.Exclude); err != nil {
		return contentErr("exclude: %v", err)
	}
	for _, e := range h.Dirty {
		if !e.valid() {
			return contentErr("dirty range %v", e)
		}
	}
	return nil
}

// lanes is one more than the highest data drive index.
func (h *header) lanes() int {
	n := 0
	for _, d := range h.Data {
		n = max(n, d.Index+1)
	}
	return n
}

func (h *header) hasData(i int) bool {
	for _, d := range h.Data {
		if d.Index == i {
			return true
		}
	}
	return false
}

// segments is the number of parity segments.
func (h *header) segments() int64 {
	return (h.Positions + int64(h.SegmentBlocks) - 1) / int64(h.SegmentBlocks)
}

func (f *File) validate(h *header) error {
	if !h.hasData(f.Drive) {
		return contentErr("file on unknown drive %d", f.Drive)
	}
	if err := backend.ValidName(f.Path); err != nil || inMeta(f.Path) {
		return contentErr("path %q", f.Path)
	}
	if f.Size < 0 || f.Hash != "" && !validHex(f.Hash, 64) {
		return contentErr("file %q", f.Path)
	}
	want := f.Blocks(h.BlockSize)
	var n, end int64
	for i, e := range f.Extents {
		if !e.valid() || i > 0 && e.Start <= end {
			return contentErr("extents of %q", f.Path)
		}
		end = e.End()
		n += e.Count
	}
	if n != want || end > h.Positions {
		return contentErr("extents of %q", f.Path)
	}
	return nil
}

func newContent(h header) *Content {
	return &Content{header: h, byPath: map[int]map[string]*File{}, pieces: map[int][]piece{}}
}

// add puts a file in the indexes. It refuses a path a drive has already.
func (c *Content) add(f *File) error {
	m := c.byPath[f.Drive]
	if m == nil {
		m = map[string]*File{}
		c.byPath[f.Drive] = m
	}
	if m[f.Path] != nil {
		return contentErr("%q is listed twice", f.Path)
	}
	m[f.Path] = f
	c.files = append(c.files, f)
	var b int64
	for _, e := range f.Extents {
		c.pieces[f.Drive] = append(c.pieces[f.Drive], piece{Extent: e, file: f, block: b})
		b += e.Count
	}
	return nil
}

// index sorts the position index and checks that no two files of a drive
// share a position, and that the set ends at the last position in use.
func (c *Content) index() error {
	var end int64
	for d, ps := range c.pieces {
		sort.Slice(ps, func(i, j int) bool { return ps[i].Start < ps[j].Start })
		for i := 1; i < len(ps); i++ {
			if ps[i].Start < ps[i-1].End() {
				return contentErr("drive %d: %q and %q share positions", d, ps[i-1].file.Path, ps[i].file.Path)
			}
		}
		if n := len(ps); n > 0 {
			end = max(end, ps[n-1].End())
		}
	}
	if end != c.Positions {
		return contentErr("%d positions, %d in use", c.Positions, end)
	}
	c.dirty = normalize(c.Dirty)
	return nil
}

// at returns the file at position p of drive d and its block there.
func (c *Content) at(d int, p int64) (*File, int64) {
	ps := c.pieces[d]
	i := sort.Search(len(ps), func(i int) bool { return ps[i].End() > p })
	if i < len(ps) && ps[i].Start <= p {
		return ps[i].file, ps[i].block + p - ps[i].Start
	}
	return nil, 0
}

// file returns a drive's file at a path.
func (c *Content) file(d int, p string) *File { return c.byPath[d][p] }

// Files returns the protected files, sorted by drive and path.
func (c *Content) Files() []*File {
	out := append([]*File(nil), c.files...)
	sortFiles(out)
	return out
}

func sortFiles(fs []*File) {
	sort.Slice(fs, func(i, j int) bool {
		if fs[i].Drive != fs[j].Drive {
			return fs[i].Drive < fs[j].Drive
		}
		return scan.Compare(fs[i].Path, fs[j].Path) < 0
	})
}

// readContent parses a content file.
func readContent(r io.Reader) (*Content, error) {
	zr, err := gzip.NewReader(r)
	if err != nil {
		return nil, contentErr("%v", err)
	}
	defer zr.Close()
	br := bufio.NewReaderSize(zr, 1<<16)
	sum := sha256.New()
	line := func() ([]byte, error) {
		var buf []byte
		for {
			part, err := br.ReadSlice('\n')
			buf = append(buf, part...)
			if len(buf) > maxLine {
				return nil, contentErr("line too long")
			}
			if err == bufio.ErrBufferFull {
				continue
			}
			if err == io.EOF && len(buf) > 0 {
				return nil, contentErr("incomplete")
			}
			if err != nil {
				if err == io.EOF {
					return nil, contentErr("incomplete")
				}
				return nil, contentErr("%v", err)
			}
			return buf, nil
		}
	}
	first, err := line()
	if err != nil {
		return nil, err
	}
	sum.Write(first)
	var h header
	if err := strictJSON(first, &h); err != nil {
		return nil, contentErr("header: %v", err)
	}
	if err := h.validate(); err != nil {
		return nil, err
	}
	c := newContent(h)
	for {
		b, err := line()
		if err != nil {
			return nil, err
		}
		if bytes.HasPrefix(b, []byte(`{"end"`)) {
			var t trailer
			if err := strictJSON(b, &t); err != nil || !t.End {
				return nil, contentErr("last line")
			}
			if t.Files != int64(len(c.files)) || t.Sum != hex.EncodeToString(sum.Sum(nil)) {
				return nil, contentErr("incomplete")
			}
			if _, err := br.ReadByte(); err != io.EOF {
				return nil, contentErr("data after the last line")
			}
			break
		}
		sum.Write(b)
		if len(c.files) >= maxFiles {
			return nil, contentErr("too many files")
		}
		f := &File{}
		if err := strictJSON(b, f); err != nil {
			return nil, contentErr("file line: %v", err)
		}
		f.ModTime = f.ModTime.UTC()
		if err := f.validate(&c.header); err != nil {
			return nil, err
		}
		if err := c.add(f); err != nil {
			return nil, err
		}
	}
	if err := c.index(); err != nil {
		return nil, err
	}
	return c, nil
}

// strictJSON decodes one JSON value and nothing after it.
func strictJSON(b []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("more than one value")
	}
	return nil
}

// encode writes the content file to w.
func (c *Content) encode(w io.Writer) error {
	zw, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
	if err != nil {
		return err
	}
	sum := sha256.New()
	out := io.MultiWriter(zw, sum)
	h := c.header
	h.Dirty = []Extent(c.dirty)
	if err := writeLine(out, &h); err != nil {
		return err
	}
	files := c.Files()
	for _, f := range files {
		if err := writeLine(out, f); err != nil {
			return err
		}
	}
	t := trailer{End: true, Files: int64(len(files)), Sum: hex.EncodeToString(sum.Sum(nil))}
	if err := writeLine(zw, &t); err != nil {
		return err
	}
	return zw.Close()
}

func writeLine(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = w.Write(append(b, '\n'))
	return err
}

// spool writes the content file to a temporary file, to be copied to every
// drive. The caller closes and removes it with the returned function.
func (c *Content) spool(dir string) (*os.File, int64, func(), error) {
	f, err := os.CreateTemp(dir, "arozbackup-parity-*.gz")
	if err != nil {
		return nil, 0, nil, err
	}
	done := func() {
		f.Close()
		os.Remove(f.Name())
	}
	if err := c.encode(f); err != nil {
		done()
		return nil, 0, nil, err
	}
	size, err := f.Seek(0, io.SeekCurrent)
	if err != nil {
		done()
		return nil, 0, nil, err
	}
	return f, size, done, nil
}

// loadContent reads the content file of one drive.
func loadContent(ctx context.Context, s backend.Store) (*Content, error) {
	rc, err := s.Get(ctx, ContentName, 0, -1)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return readContent(rc)
}
