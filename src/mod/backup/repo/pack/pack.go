// Package pack reads and writes the binary structures of a repository:
// pack headers (FORMAT.md 6.2.5) and index files (6.2.6). Both are parsed
// from untrusted storage, so every length is checked before it is used.
package pack

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"

	backup "imuslab.com/arozos/mod/backup"
)

// ID names a blob or an object: 32 bytes, written as 64 hex digits.
type ID [32]byte

// String writes the id in hex.
func (id ID) String() string { return hex.EncodeToString(id[:]) }

// Short returns the first 8 hex digits, for people.
func (id ID) Short() string { return id.String()[:8] }

// IsZero reports whether the id is all zeros (unset).
func (id ID) IsZero() bool { return id == ID{} }

// MarshalText writes the id in hex.
func (id ID) MarshalText() ([]byte, error) { return []byte(id.String()), nil }

// UnmarshalText reads 64 lowercase hex digits.
func (id *ID) UnmarshalText(b []byte) error {
	p, err := ParseID(string(b))
	if err != nil {
		return err
	}
	*id = p
	return nil
}

// ParseID reads an id from 64 lowercase hex digits.
func ParseID(s string) (ID, error) {
	var id ID
	if len(s) != 64 {
		return id, fmt.Errorf("%q is not an id", s)
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return id, fmt.Errorf("%q is not an id", s)
		}
	}
	_, err := hex.Decode(id[:], []byte(s))
	return id, err
}

// Types of blobs.
const (
	Data byte = 1 // a chunk of a file
	Tree byte = 2 // the listing of a folder
)

// Entry describes one blob of a pack.
type Entry struct {
	Type   byte
	Stored uint32 // size of the blob's box in the pack
	Length uint32 // size of the blob's data
	ID     ID
}

// EntrySize is the encoded size of an Entry.
const EntrySize = 1 + 4 + 4 + 32

// Limits of what a reader accepts.
const (
	MaxHeader = 16 << 20       // a pack header's data
	MaxPack   = 4<<30 - 1      // a pack, so offsets fit in 32 bits
	MaxIndex  = 1 << 30        // an index file's data
	headerMag = "ABPK\x01"     // magic and version of a pack header
	indexMag  = "ABIX\x01"     // magic and version of an index file
	packRec   = 32 + 8 + 4     // fixed part of an index record
	minHeader = len(headerMag) // an empty header, which no valid pack has
)

func corrupt(what, format string, args ...any) error {
	return fmt.Errorf("%w: %s: %s", backup.ErrCorrupt, what, fmt.Sprintf(format, args...))
}

func putEntry(b []byte, e Entry) {
	b[0] = e.Type
	binary.LittleEndian.PutUint32(b[1:], e.Stored)
	binary.LittleEndian.PutUint32(b[5:], e.Length)
	copy(b[9:], e.ID[:])
}

func getEntry(b []byte) Entry {
	e := Entry{Type: b[0], Stored: binary.LittleEndian.Uint32(b[1:]), Length: binary.LittleEndian.Uint32(b[5:])}
	copy(e.ID[:], b[9:EntrySize])
	return e
}

func checkEntry(what string, i int, e Entry) error {
	if e.Type != Data && e.Type != Tree {
		return corrupt(what, "entry %d has type %d", i, e.Type)
	}
	if e.Stored == 0 {
		return corrupt(what, "entry %d is empty", i)
	}
	return nil
}

// EncodeHeader returns the data of a pack header.
func EncodeHeader(entries []Entry) []byte {
	b := make([]byte, len(headerMag)+len(entries)*EntrySize)
	copy(b, headerMag)
	for i, e := range entries {
		putEntry(b[len(headerMag)+i*EntrySize:], e)
	}
	return b
}

// DecodeHeader reads the data of a pack header.
func DecodeHeader(b []byte) ([]Entry, error) {
	if len(b) < minHeader || string(b[:len(headerMag)]) != headerMag {
		if len(b) >= 5 && string(b[:4]) == headerMag[:4] {
			return nil, fmt.Errorf("%w: pack header version %d", backup.ErrFormatTooNew, b[4])
		}
		return nil, corrupt("pack header", "no magic")
	}
	body := b[len(headerMag):]
	if len(body) == 0 || len(body)%EntrySize != 0 {
		return nil, corrupt("pack header", "%d bytes of entries", len(body))
	}
	entries := make([]Entry, len(body)/EntrySize)
	for i := range entries {
		entries[i] = getEntry(body[i*EntrySize:])
		if err := checkEntry("pack header", i, entries[i]); err != nil {
			return nil, err
		}
	}
	return entries, nil
}

// Trailer returns the 4 bytes that end a pack.
func Trailer(headerBox int) []byte {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, uint32(headerBox))
	return b
}

// HeaderLength reads the trailer of a pack of size bytes and returns the
// size of its header box.
func HeaderLength(trailer []byte, size int64) (int64, error) {
	if len(trailer) != 4 {
		return 0, errors.New("a trailer is 4 bytes")
	}
	n := int64(binary.LittleEndian.Uint32(trailer))
	if size < 4 || size > MaxPack || n == 0 || n > size-4 {
		return 0, corrupt("pack", "header of %d bytes in a pack of %d", n, size)
	}
	return n, nil
}

// Check confirms that entries fill a pack of size bytes whose header box
// has headerBox bytes.
func Check(entries []Entry, headerBox, size int64) error {
	sum := headerBox + 4
	for _, e := range entries {
		sum += int64(e.Stored)
	}
	if sum != size {
		return corrupt("pack", "entries and header add up to %d bytes, the pack has %d", sum, size)
	}
	return nil
}

// Offsets returns where each blob starts.
func Offsets(entries []Entry) []uint32 {
	out := make([]uint32, len(entries))
	var off uint32
	for i, e := range entries {
		out[i] = off
		off += e.Stored
	}
	return out
}

// Record is one pack in an index file.
type Record struct {
	ID      ID
	Size    uint64
	Entries []Entry
}

// EncodeIndex returns the data of an index file.
func EncodeIndex(records []Record) []byte {
	n := len(indexMag)
	for _, r := range records {
		n += packRec + len(r.Entries)*EntrySize
	}
	b := make([]byte, n)
	copy(b, indexMag)
	p := len(indexMag)
	for _, r := range records {
		copy(b[p:], r.ID[:])
		binary.LittleEndian.PutUint64(b[p+32:], r.Size)
		binary.LittleEndian.PutUint32(b[p+40:], uint32(len(r.Entries)))
		p += packRec
		for _, e := range r.Entries {
			putEntry(b[p:], e)
			p += EntrySize
		}
	}
	return b
}

// DecodeIndex reads the data of an index file, checking that each record
// adds up: its blobs fit in the pack size it gives.
func DecodeIndex(b []byte) ([]Record, error) {
	if len(b) < len(indexMag) || string(b[:len(indexMag)]) != indexMag {
		if len(b) >= 5 && string(b[:4]) == indexMag[:4] {
			return nil, fmt.Errorf("%w: index version %d", backup.ErrFormatTooNew, b[4])
		}
		return nil, corrupt("index", "no magic")
	}
	var out []Record
	p := len(indexMag)
	for p < len(b) {
		if len(b)-p < packRec {
			return nil, corrupt("index", "record cut short at byte %d", p)
		}
		var r Record
		copy(r.ID[:], b[p:p+32])
		r.Size = binary.LittleEndian.Uint64(b[p+32:])
		count := int64(binary.LittleEndian.Uint32(b[p+40:]))
		p += packRec
		if count == 0 || count > int64(len(b)-p)/EntrySize {
			return nil, corrupt("index", "pack %s lists %d blobs in %d bytes", r.ID.Short(), count, len(b)-p)
		}
		if r.Size > MaxPack {
			return nil, corrupt("index", "pack %s has %d bytes", r.ID.Short(), r.Size)
		}
		r.Entries = make([]Entry, count)
		var sum uint64
		for i := range r.Entries {
			r.Entries[i] = getEntry(b[p:])
			if err := checkEntry("index", i, r.Entries[i]); err != nil {
				return nil, err
			}
			sum += uint64(r.Entries[i].Stored)
			p += EntrySize
		}
		if sum+4 >= r.Size {
			return nil, corrupt("index", "blobs of pack %s add up to %d bytes, the pack has %d", r.ID.Short(), sum, r.Size)
		}
		out = append(out, r)
	}
	return out, nil
}
