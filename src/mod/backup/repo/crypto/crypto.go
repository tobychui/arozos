// Package crypto seals what a repository stores (FORMAT.md 6.2.2 to 6.2.4):
// boxes that are compressed and, in an encrypted repository, sealed with
// AES-256-GCM; blob ids; and the key files and recovery kit that guard the
// master key.
package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"

	"github.com/klauspost/compress/zstd"

	backup "imuslab.com/arozos/mod/backup"
)

// Codec bytes of a box.
const (
	codecRaw  = 0
	codecZstd = 1
)

// Sizes.
const (
	KeySize   = 32 // every key and the recovery key
	NonceSize = 12
	TagSize   = 16
)

// Overhead is the most a box adds to its data: the codec byte, and the
// nonce and tag when encrypted.
const Overhead = 1 + NonceSize + TagSize

// MasterKey is the secret of an encrypted repository. It never changes.
type MasterKey struct {
	Encrypt [KeySize]byte // seals boxes
	MAC     [KeySize]byte // names blobs
	Chunker [KeySize]byte // seeds the chunker
}

// NewMasterKey returns a random master key.
func NewMasterKey() (*MasterKey, error) {
	var k MasterKey
	for _, b := range [][]byte{k.Encrypt[:], k.MAC[:], k.Chunker[:]} {
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
	}
	return &k, nil
}

type masterJSON struct {
	Encrypt string `json:"encrypt"`
	MAC     string `json:"mac"`
	Chunker string `json:"chunker"`
}

// MarshalJSON writes the three keys in standard base64.
func (k *MasterKey) MarshalJSON() ([]byte, error) {
	enc := base64.StdEncoding.EncodeToString
	return json.Marshal(masterJSON{enc(k.Encrypt[:]), enc(k.MAC[:]), enc(k.Chunker[:])})
}

// UnmarshalJSON reads what MarshalJSON writes.
func (k *MasterKey) UnmarshalJSON(b []byte) error {
	var m masterJSON
	if err := json.Unmarshal(b, &m); err != nil {
		return err
	}
	for _, f := range []struct {
		dst []byte
		src string
	}{{k.Encrypt[:], m.Encrypt}, {k.MAC[:], m.MAC}, {k.Chunker[:], m.Chunker}} {
		raw, err := base64.StdEncoding.DecodeString(f.src)
		if err != nil || len(raw) != KeySize {
			return errors.New("master key: a key is not 32 bytes of base64")
		}
		copy(f.dst, raw)
	}
	return nil
}

// Codec turns data into boxes and back. A nil master key gives the codec of
// an unencrypted repository. Its methods are safe for concurrent use.
type Codec struct {
	aead cipher.AEAD
	mac  []byte
}

// NewCodec returns the codec for a repository; k is nil when it is not
// encrypted.
func NewCodec(k *MasterKey) (*Codec, error) {
	if k == nil {
		return &Codec{}, nil
	}
	block, err := aes.NewCipher(k.Encrypt[:])
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Codec{aead: aead, mac: append([]byte(nil), k.MAC[:]...)}, nil
}

// Encrypted reports whether boxes are sealed.
func (c *Codec) Encrypted() bool { return c.aead != nil }

// ID names a blob: the SHA-256 of its data, or its HMAC-SHA-256 with the
// MAC key in an encrypted repository.
func (c *Codec) ID(data []byte) [32]byte {
	if c.mac == nil {
		return sha256.Sum256(data)
	}
	h := hmac.New(sha256.New, c.mac)
	h.Write(data)
	var id [32]byte
	h.Sum(id[:0])
	return id
}

var (
	encOnce sync.Once
	encoder *zstd.Encoder
	encErr  error
)

func zstdEncoder() (*zstd.Encoder, error) {
	encOnce.Do(func() {
		// Single-segment frames carry the content size in their header, so a
		// reader knows how much memory a frame needs before decoding it.
		encoder, encErr = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault), zstd.WithEncoderCRC(false), zstd.WithSingleSegment(true))
	})
	return encoder, encErr
}

// Seal returns the box of data. With compress, the data is stored
// compressed when that makes it at least 1/32 smaller.
func (c *Codec) Seal(data []byte, compress bool) ([]byte, error) {
	var plain []byte
	if compress && len(data) >= 64 {
		enc, err := zstdEncoder()
		if err != nil {
			return nil, err
		}
		z := enc.EncodeAll(data, make([]byte, 1, len(data)/2+64))
		if len(z)-1 < len(data)-len(data)/32 {
			z[0] = codecZstd
			plain = z
		}
	}
	if plain == nil {
		plain = make([]byte, 1+len(data))
		plain[0] = codecRaw
		copy(plain[1:], data)
	}
	if c.aead == nil {
		return plain, nil
	}
	box := make([]byte, NonceSize, NonceSize+len(plain)+TagSize)
	if _, err := rand.Read(box); err != nil {
		return nil, err
	}
	return c.aead.Seal(box, box[:NonceSize], plain, nil), nil
}

// Open returns the data in a box, refusing data longer than max bytes. A
// box that is damaged, or sealed with another key, gives backup.ErrCorrupt.
func (c *Codec) Open(box []byte, max int) ([]byte, error) {
	plain := box
	if c.aead != nil {
		if len(box) < NonceSize+TagSize+1 {
			return nil, fmt.Errorf("%w: box of %d bytes is too short", backup.ErrCorrupt, len(box))
		}
		var err error
		plain, err = c.aead.Open(nil, box[:NonceSize], box[NonceSize:], nil)
		if err != nil {
			return nil, fmt.Errorf("%w: box does not decrypt (damaged, or another key)", backup.ErrCorrupt)
		}
	}
	if len(plain) < 1 {
		return nil, fmt.Errorf("%w: empty box", backup.ErrCorrupt)
	}
	switch plain[0] {
	case codecRaw:
		if len(plain)-1 > max {
			return nil, fmt.Errorf("%w: box holds %d bytes, at most %d expected", backup.ErrCorrupt, len(plain)-1, max)
		}
		if c.aead != nil {
			return plain[1:], nil // the slice is ours
		}
		return append([]byte(nil), plain[1:]...), nil
	case codecZstd:
		return decompress(plain[1:], max)
	}
	return nil, fmt.Errorf("%w: box codec %d", backup.ErrFormatTooNew, plain[0])
}

var (
	decMu    sync.Mutex
	decoders = map[int]*zstd.Decoder{}
)

// decoderFor returns a decoder that refuses output longer than max.
func decoderFor(max int) (*zstd.Decoder, error) {
	decMu.Lock()
	defer decMu.Unlock()
	if d, ok := decoders[max]; ok {
		return d, nil
	}
	// The decoder checks its limit a block ahead, so it gets a block's worth
	// of room; decompress checks the exact size.
	d, err := zstd.NewReader(nil, zstd.WithDecoderMaxMemory(uint64(max)+1<<20))
	if err != nil {
		return nil, err
	}
	decoders[max] = d
	return d, nil
}

func decompress(src []byte, max int) ([]byte, error) {
	var h zstd.Header
	if err := h.Decode(src); err != nil {
		return nil, fmt.Errorf("%w: compressed box: %v", backup.ErrCorrupt, err)
	}
	if !h.HasFCS {
		return nil, fmt.Errorf("%w: compressed box without its size", backup.ErrCorrupt)
	}
	if h.FrameContentSize > uint64(max) {
		return nil, fmt.Errorf("%w: box holds %d bytes, at most %d expected", backup.ErrCorrupt, h.FrameContentSize, max)
	}
	d, err := decoderFor(max)
	if err != nil {
		return nil, err
	}
	out, err := d.DecodeAll(src, make([]byte, 0, int(h.FrameContentSize)))
	if err != nil {
		return nil, fmt.Errorf("%w: compressed box: %v", backup.ErrCorrupt, err)
	}
	if len(out) > max || uint64(len(out)) != h.FrameContentSize {
		return nil, fmt.Errorf("%w: box holds %d bytes, at most %d expected", backup.ErrCorrupt, len(out), max)
	}
	return out, nil
}
