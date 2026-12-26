package mirror

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/scan"
)

// Entry is one file in a mirror's hash list (FORMAT.md 6.1).
type Entry struct {
	// Path on the target.
	Path string
	// Size in bytes.
	Size int64
	// ModTime is the source's modification time, which the copy on the
	// target also carries.
	ModTime time.Time
	// Hash is the SHA-256 of the content, lowercase hex, or "" if unknown.
	Hash string
	// Entropy of the first 64 KiB in bits per byte, or -1 if unknown.
	Entropy float64
	// Checked is when the content was last hashed from the source.
	Checked time.Time
	// Gone is when a sync first found the file missing from the source.
	Gone time.Time
	// Kept marks an old version set aside by the keep-both policy.
	Kept bool
	// Damaged marks a copy that verify found damaged; the next run copies
	// it again.
	Damaged bool
}

const (
	listFormat    = "arozbackup-hashlist"
	journalFormat = "arozbackup-journal"
	listVersion   = 1
	maxLine       = 64 << 10
	maxPath       = 32 << 10
)

type listHeader struct {
	Format    string    `json:"format"`
	Version   int       `json:"version"`
	Order     string    `json:"order,omitempty"`     // "exact" or "folded"; journals have none
	Precision int64     `json:"precision,omitempty"` // the target's time precision in nanoseconds
	Run       string    `json:"run"`
	Created   time.Time `json:"created"`
}

type wireEntry struct {
	P string `json:"p,omitempty"`
	S int64  `json:"s"`
	M int64  `json:"m"`
	H string `json:"h,omitempty"`
	E *int   `json:"e,omitempty"`
	C int64  `json:"c,omitempty"`
	G int64  `json:"g,omitempty"`
	K bool   `json:"k,omitempty"`
	D bool   `json:"d,omitempty"`
}

type wireTrailer struct {
	End bool  `json:"end"`
	N   int64 `json:"n"`
}

// listWriter writes a hash list or a journal.
type listWriter struct {
	gz      *gzip.Writer
	bw      *bufio.Writer
	ordered bool
	order   scan.Order
	last    string
	n       int64
}

func newListWriter(w io.Writer, h listHeader, ordered bool, order scan.Order) (*listWriter, error) {
	gz, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
	if err != nil {
		return nil, err
	}
	lw := &listWriter{gz: gz, bw: bufio.NewWriterSize(gz, 64<<10), ordered: ordered, order: order}
	h.Version = listVersion
	if ordered {
		h.Order = order.String()
	}
	if err := lw.line(h); err != nil {
		return nil, err
	}
	return lw, nil
}

func (w *listWriter) line(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	_, err = w.bw.Write(data)
	return err
}

// Add appends an entry. A sorted list refuses entries out of order.
func (w *listWriter) Add(e Entry) error {
	if w.ordered {
		if w.n > 0 && w.order.Compare(w.last, e.Path) >= 0 {
			return fmt.Errorf("hash list: %q written after %q", e.Path, w.last)
		}
		w.last = e.Path
	}
	w.n++
	we := wireEntry{P: e.Path, S: e.Size, M: e.ModTime.UnixNano(), H: e.Hash, K: e.Kept, D: e.Damaged}
	if e.Entropy >= 0 {
		v := int(e.Entropy*100 + 0.5)
		if v > 800 {
			v = 800
		}
		we.E = &v
	}
	if !e.Checked.IsZero() {
		we.C = e.Checked.Unix()
	}
	if !e.Gone.IsZero() {
		we.G = e.Gone.Unix()
	}
	return w.line(we)
}

// Close writes the trailer and flushes. It does not close the underlying writer.
func (w *listWriter) Close() error {
	if err := w.line(wireTrailer{End: true, N: w.n}); err != nil {
		return err
	}
	if err := w.bw.Flush(); err != nil {
		return err
	}
	return w.gz.Close()
}

// listReader reads a hash list or journal. Everything in it is checked:
// the list comes from the target, which anyone may have touched.
type listReader struct {
	gz      *gzip.Reader
	sc      *bufio.Scanner
	header  listHeader
	ordered bool
	order   scan.Order
	last    string
	n       int64
	done    bool
}

func corrupt(format string, args ...any) error {
	return fmt.Errorf("%w: hash list: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
}

func newListReader(r io.Reader, format string) (*listReader, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return nil, corrupt("%v", err)
	}
	gz.Multistream(false)
	sc := bufio.NewScanner(gz)
	sc.Buffer(make([]byte, 4096), maxLine)
	lr := &listReader{gz: gz, sc: sc}
	if !sc.Scan() {
		if err := sc.Err(); err != nil {
			return nil, corrupt("%v", err)
		}
		return nil, corrupt("empty")
	}
	var h listHeader
	if err := json.Unmarshal(sc.Bytes(), &h); err != nil {
		return nil, corrupt("header: %v", err)
	}
	if h.Format != format {
		return nil, corrupt("format %q, want %q", h.Format, format)
	}
	if h.Version != listVersion {
		if h.Version > listVersion {
			return nil, fmt.Errorf("%w: hash list version %d", backup.ErrFormatTooNew, h.Version)
		}
		return nil, corrupt("version %d", h.Version)
	}
	switch h.Order {
	case "exact":
		lr.ordered, lr.order = true, scan.Exact
	case "folded":
		lr.ordered, lr.order = true, scan.Folded
	case "":
		if format == listFormat {
			return nil, corrupt("no order")
		}
	default:
		return nil, corrupt("order %q", h.Order)
	}
	if h.Precision < 0 || h.Precision > int64(time.Hour) {
		return nil, corrupt("precision %d", h.Precision)
	}
	lr.header = h
	return lr, nil
}

// Next returns the next entry, or io.EOF after a complete list.
func (r *listReader) Next() (Entry, error) {
	if r.done {
		return Entry{}, io.EOF
	}
	if !r.sc.Scan() {
		if err := r.sc.Err(); err != nil {
			return Entry{}, corrupt("%v", err)
		}
		return Entry{}, corrupt("ends without its last line; it may have been cut short")
	}
	line := r.sc.Bytes()
	if strings.HasPrefix(string(line), `{"end"`) {
		var t wireTrailer
		if err := json.Unmarshal(line, &t); err != nil || !t.End {
			return Entry{}, corrupt("bad last line")
		}
		if t.N != r.n {
			return Entry{}, corrupt("last line counts %d entries, found %d", t.N, r.n)
		}
		if r.sc.Scan() {
			return Entry{}, corrupt("data after the last line")
		}
		if err := r.sc.Err(); err != nil {
			return Entry{}, corrupt("%v", err)
		}
		r.done = true
		return Entry{}, io.EOF
	}
	var w wireEntry
	if err := json.Unmarshal(line, &w); err != nil {
		return Entry{}, corrupt("entry %d: %v", r.n+1, err)
	}
	e, err := r.check(w)
	if err != nil {
		return Entry{}, err
	}
	r.n++
	return e, nil
}

func (r *listReader) check(w wireEntry) (Entry, error) {
	n := r.n + 1
	if len(w.P) > maxPath || backend.ValidName(w.P) != nil {
		return Entry{}, corrupt("entry %d: bad path", n)
	}
	if isMeta(w.P) {
		return Entry{}, corrupt("entry %d: path inside %s", n, backup.MetaDir)
	}
	if w.S < 0 {
		return Entry{}, corrupt("entry %d: negative size", n)
	}
	if w.H != "" && !validHash(w.H) {
		return Entry{}, corrupt("entry %d: bad hash", n)
	}
	if w.E != nil && (*w.E < 0 || *w.E > 800) {
		return Entry{}, corrupt("entry %d: bad entropy", n)
	}
	if w.C < 0 || w.G < 0 {
		return Entry{}, corrupt("entry %d: bad time", n)
	}
	if r.ordered {
		if r.n > 0 && r.order.Compare(r.last, w.P) >= 0 {
			return Entry{}, corrupt("entry %d: %q is out of order", n, w.P)
		}
		r.last = w.P
	}
	e := Entry{Path: w.P, Size: w.S, ModTime: time.Unix(0, w.M), Hash: w.H, Entropy: -1, Kept: w.K, Damaged: w.D}
	if w.E != nil {
		e.Entropy = float64(*w.E) / 100
	}
	if w.C > 0 {
		e.Checked = time.Unix(w.C, 0)
	}
	if w.G > 0 {
		e.Gone = time.Unix(w.G, 0)
	}
	return e, nil
}

func validHash(h string) bool {
	if len(h) != 64 {
		return false
	}
	for _, c := range []byte(h) {
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// isMeta reports whether a target path lies in the .arozbackup folder, in
// any spelling (some targets ignore case).
func isMeta(p string) bool {
	first, _, _ := strings.Cut(p, "/")
	return scan.Fold(first) == backup.MetaDir
}

// cursor looks entries up in a sorted list, for paths asked in that order.
// Asking for the same path again returns the same answer.
type cursor struct {
	r     *listReader
	order scan.Order
	cur   Entry
	have  bool
	done  bool
	err   error

	lastAsk   string
	lastFound bool
	last      Entry
	asked     bool
}

func (c *cursor) find(p string) (Entry, bool) {
	if c.asked && c.order.Compare(c.lastAsk, p) == 0 {
		return c.last, c.lastFound
	}
	c.asked, c.lastAsk = true, p
	c.last, c.lastFound = c.next(p)
	return c.last, c.lastFound
}

func (c *cursor) next(p string) (Entry, bool) {
	for !c.done && c.err == nil {
		if !c.have {
			e, err := c.r.Next()
			if err == io.EOF {
				c.done = true
				break
			}
			if err != nil {
				c.err = err
				break
			}
			c.cur, c.have = e, true
		}
		switch cmp := c.order.Compare(c.cur.Path, p); {
		case cmp < 0:
			c.have = false
		case cmp == 0:
			c.have = false
			return c.cur, true
		default:
			return Entry{}, false
		}
	}
	return Entry{}, false
}

// index answers "what does the hash list say about this target file?"
// during a run: from the journal of an interrupted run first, then from the
// hash list, streamed when it is in this run's order and loaded otherwise.
type index struct {
	order   scan.Order
	journal map[string]Entry
	cur     *cursor
	all     map[string]Entry
	warn    func(error) // reports a damaged list once
	warned  bool
}

func (ix *index) find(p string) (Entry, bool) {
	var e Entry
	var ok bool
	switch {
	case ix.cur != nil:
		e, ok = ix.cur.find(p)
		if ix.cur.err != nil && !ix.warned {
			ix.warned = true
			if ix.warn != nil {
				ix.warn(ix.cur.err)
			}
		}
	case ix.all != nil:
		e, ok = ix.all[ix.order.Key(p)]
	}
	if j, jok := ix.journal[ix.order.Key(p)]; jok {
		return j, true
	}
	return e, ok
}

var errNoList = errors.New("no hash list")
