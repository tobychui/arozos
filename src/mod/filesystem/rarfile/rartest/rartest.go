/*
Package rartest writes small RAR 5 archives for tests. Nothing in Go can
create RAR files, so this writes the container by hand, with every file stored
uncompressed.
*/
package rartest

import (
	"encoding/binary"
	"hash/crc32"
)

// File is one entry of a test archive.
type File struct {
	Name      string
	Data      []byte
	Dir       bool
	Encrypted bool   // marked as encrypted, the data is left as it is
	Symlink   string // makes the entry a symbolic link to this target
}

const (
	blockMain    = 1
	blockFile    = 2
	blockCrypt   = 4
	blockEnd     = 5
	hasExtra     = 0x01
	hasData      = 0x02
	fromPrevious = 0x08
	toNext       = 0x10
	isDir        = 0x01
	hasCRC       = 0x04
	multiVolume  = 0x01
	volumeNumber = 0x02
	endNotLast   = 0x01
	extraCrypt   = 1
	extraLink    = 5
	hostUnix     = 1
)

var signature = []byte("Rar!\x1a\x07\x01\x00")

// Build returns an archive holding the files in the given order.
func Build(files ...File) []byte {
	out := append([]byte{}, signature...)
	out = append(out, block(uvarints(blockMain, 0, 0), nil)...)
	for _, f := range files {
		out = append(out, fileBlock(f, f.Data, crc32.ChecksumIEEE(f.Data), 0)...)
	}
	return append(out, block(uvarints(blockEnd, 0, 0), nil)...)
}

// BuildSplit returns the two parts of an archive that holds f, with the first
// at bytes of its data in the first part.
func BuildSplit(f File, at int) (first, second []byte) {
	head, tail := f.Data[:at], f.Data[at:]

	first = append([]byte{}, signature...)
	first = append(first, block(uvarints(blockMain, 0, multiVolume), nil)...)
	first = append(first, fileBlock(f, head, crc32.ChecksumIEEE(head), toNext)...)
	first = append(first, block(uvarints(blockEnd, 0, endNotLast), nil)...)

	second = append([]byte{}, signature...)
	second = append(second, block(uvarints(blockMain, 0, multiVolume|volumeNumber, 1), nil)...)
	second = append(second, fileBlock(f, tail, crc32.ChecksumIEEE(f.Data), fromPrevious)...)
	second = append(second, block(uvarints(blockEnd, 0, 0), nil)...)
	return first, second
}

// EncryptedHeaders returns the start of an archive whose file list is
// encrypted, which cannot be read without the password.
func EncryptedHeaders() []byte {
	header := uvarints(blockCrypt, 0, 0, 0) // version 0, no password check
	header = append(header, 15)             // key derivation rounds, as a power of 2
	header = append(header, make([]byte, 16)...)
	return append(append([]byte{}, signature...), block(header, nil)...)
}

func fileBlock(f File, data []byte, sum uint32, splitFlags uint64) []byte {
	var extra []byte
	if f.Encrypted {
		record := uvarints(extraCrypt, 0, 0) // version 0, no password check
		record = append(record, 15)
		record = append(record, make([]byte, 32)...) // salt and IV
		extra = append(extra, sized(record)...)
	}
	if f.Symlink != "" {
		record := uvarints(extraLink, 1, 0, uint64(len(f.Symlink))) // 1 = Unix symlink
		extra = append(extra, sized(append(record, f.Symlink...))...)
	}

	flags := splitFlags | hasData
	if len(extra) > 0 {
		flags |= hasExtra
	}
	header := uvarints(blockFile, flags)
	if len(extra) > 0 {
		header = binary.AppendUvarint(header, uint64(len(extra)))
	}

	fileFlags, attributes := uint64(hasCRC), uint64(0o644)
	if f.Dir {
		fileFlags, attributes, data = isDir, 0o755, nil
	}
	header = append(header, uvarints(uint64(len(data)), fileFlags, uint64(len(f.Data)), attributes)...)
	if !f.Dir {
		header = binary.LittleEndian.AppendUint32(header, sum)
	}
	header = append(header, uvarints(0, hostUnix, uint64(len(f.Name)))...) // 0 = stored
	header = append(header, f.Name...)
	return block(append(header, extra...), data)
}

// block frames a header: CRC32 of what follows up to the data, header size,
// header, data.
func block(header, data []byte) []byte {
	framed := sized(header)
	out := binary.LittleEndian.AppendUint32(nil, crc32.ChecksumIEEE(framed))
	out = append(out, framed...)
	return append(out, data...)
}

func sized(b []byte) []byte {
	return append(binary.AppendUvarint(nil, uint64(len(b))), b...)
}

// uvarints encodes the values as RAR 5 variable length integers.
func uvarints(values ...uint64) []byte {
	var out []byte
	for _, v := range values {
		out = binary.AppendUvarint(out, v)
	}
	return out
}
