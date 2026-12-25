package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/hkdf"

	backup "imuslab.com/arozos/mod/backup"
)

// ErrWrongSecret: no key file of the repository opens with the passphrase
// or recovery key given.
var ErrWrongSecret = errors.New("the passphrase or recovery key does not fit this backup")

// Kinds of key files.
const (
	KindPassphrase = "passphrase"
	KindRecovery   = "recovery"
)

// KDF names.
const (
	kdfArgon2id = "argon2id"
	kdfHKDF     = "hkdf-sha256"
)

// recoveryInfo is the HKDF info string of recovery keys.
const recoveryInfo = "arozbackup recovery key"

// MaxKeyFile is the largest key file a reader accepts.
const MaxKeyFile = 64 << 10

// MaxPassphrase is the longest passphrase accepted, in bytes.
const MaxPassphrase = 1024

// Argon2Params are the cost settings of a passphrase.
type Argon2Params struct {
	Time    uint32 // passes
	Memory  uint32 // KiB
	Threads uint8
}

// DefaultArgon2 takes about a second on a small ARM board and 64 MiB of
// memory.
var DefaultArgon2 = Argon2Params{Time: 3, Memory: 64 << 10, Threads: 4}

// Bounds a reader enforces before running Argon2id (FORMAT.md 6.2.3).
const (
	minTime, maxTime       = 1, 16
	minMemory, maxMemory   = 8 << 10, 1 << 20
	minThreads, maxThreads = 1, 64
	minSalt, maxSalt       = 16, 64
)

// KDF says how a key file turns its secret into the key that wraps the
// master key.
type KDF struct {
	Algorithm string `json:"algorithm"`
	Time      uint32 `json:"time,omitempty"`
	Memory    uint32 `json:"memory,omitempty"`
	Threads   uint8  `json:"threads,omitempty"`
	Salt      string `json:"salt"`
}

// KeyFile is one file of keys/ (FORMAT.md 6.2.3).
type KeyFile struct {
	Version int       `json:"version"`
	Kind    string    `json:"kind"`
	Created time.Time `json:"created"`
	KDF     KDF       `json:"kdf"`
	Data    string    `json:"data"`

	salt []byte
	data []byte
}

// Secret is what unlocks a repository: a passphrase or a recovery key.
type Secret struct {
	Passphrase string
	Recovery   []byte
}

// Kind is the kind of key file the secret opens.
func (s Secret) Kind() string {
	if s.Recovery != nil {
		return KindRecovery
	}
	return KindPassphrase
}

// CheckPassphrase reports whether a passphrase may be used.
func CheckPassphrase(p string) error {
	switch {
	case p == "":
		return errors.New("the passphrase is empty")
	case len(p) > MaxPassphrase:
		return fmt.Errorf("the passphrase is longer than %d bytes", MaxPassphrase)
	case !utf8.ValidString(p):
		return errors.New("the passphrase is not valid text")
	}
	return nil
}

func randomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	_, err := io.ReadFull(rand.Reader, b)
	return b, err
}

func sealWith(kek []byte, plain []byte) ([]byte, error) {
	block, err := aes.NewCipher(kek)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce, err := randomBytes(NonceSize)
	if err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, plain, nil), nil
}

func openWith(kek []byte, sealed []byte) ([]byte, error) {
	block, err := aes.NewCipher(kek)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(sealed) < NonceSize+TagSize {
		return nil, ErrWrongSecret
	}
	plain, err := aead.Open(nil, sealed[:NonceSize], sealed[NonceSize:], nil)
	if err != nil {
		return nil, ErrWrongSecret
	}
	return plain, nil
}

func (f *KeyFile) kek(s Secret) ([]byte, error) {
	switch f.KDF.Algorithm {
	case kdfArgon2id:
		return argon2.IDKey([]byte(s.Passphrase), f.salt, f.KDF.Time, f.KDF.Memory, f.KDF.Threads, KeySize), nil
	case kdfHKDF:
		kek := make([]byte, KeySize)
		if _, err := io.ReadFull(hkdf.New(sha256.New, s.Recovery, f.salt, []byte(recoveryInfo)), kek); err != nil {
			return nil, err
		}
		return kek, nil
	}
	return nil, fmt.Errorf("%w: key derivation %q", backup.ErrFormatTooNew, f.KDF.Algorithm)
}

func wrap(k *MasterKey, f *KeyFile, s Secret) ([]byte, error) {
	salt, err := randomBytes(32)
	if err != nil {
		return nil, err
	}
	f.salt = salt
	f.KDF.Salt = base64.StdEncoding.EncodeToString(salt)
	kek, err := f.kek(s)
	if err != nil {
		return nil, err
	}
	mk, err := json.Marshal(k)
	if err != nil {
		return nil, err
	}
	sealed, err := sealWith(kek, mk)
	if err != nil {
		return nil, err
	}
	f.Data = base64.StdEncoding.EncodeToString(sealed)
	return json.Marshal(f)
}

// WrapPassphrase returns a key file that opens with passphrase.
func WrapPassphrase(k *MasterKey, passphrase string, p Argon2Params, created time.Time) ([]byte, error) {
	if err := CheckPassphrase(passphrase); err != nil {
		return nil, err
	}
	if p.Time < minTime || p.Time > maxTime || p.Memory < minMemory || p.Memory > maxMemory || p.Threads < minThreads || p.Threads > maxThreads {
		return nil, errors.New("argon2id settings out of range")
	}
	f := &KeyFile{
		Version: 1,
		Kind:    KindPassphrase,
		Created: created.UTC(),
		KDF:     KDF{Algorithm: kdfArgon2id, Time: p.Time, Memory: p.Memory, Threads: p.Threads},
	}
	return wrap(k, f, Secret{Passphrase: passphrase})
}

// WrapRecovery returns a key file that opens with a recovery key.
func WrapRecovery(k *MasterKey, recovery []byte, created time.Time) ([]byte, error) {
	if len(recovery) != KeySize {
		return nil, errors.New("a recovery key is 32 bytes")
	}
	f := &KeyFile{
		Version: 1,
		Kind:    KindRecovery,
		Created: created.UTC(),
		KDF:     KDF{Algorithm: kdfHKDF},
	}
	return wrap(k, f, Secret{Recovery: recovery})
}

// ParseKeyFile reads and checks a key file, without running any key
// derivation.
func ParseKeyFile(b []byte) (*KeyFile, error) {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("%w: key file: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
	}
	if len(b) > MaxKeyFile {
		return nil, bad("%d bytes", len(b))
	}
	var f KeyFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, bad("not JSON")
	}
	if f.Version > 1 {
		return nil, fmt.Errorf("%w: key file version %d", backup.ErrFormatTooNew, f.Version)
	}
	if f.Version < 1 {
		return nil, bad("version %d", f.Version)
	}
	salt, err := base64.StdEncoding.DecodeString(f.KDF.Salt)
	if err != nil || len(salt) < minSalt || len(salt) > maxSalt {
		return nil, bad("salt")
	}
	f.salt = salt
	switch {
	case f.Kind == KindPassphrase && f.KDF.Algorithm == kdfArgon2id:
		if f.KDF.Time < minTime || f.KDF.Time > maxTime || f.KDF.Memory < minMemory || f.KDF.Memory > maxMemory ||
			f.KDF.Threads < minThreads || f.KDF.Threads > maxThreads {
			return nil, bad("argon2id settings out of range")
		}
	case f.Kind == KindRecovery && f.KDF.Algorithm == kdfHKDF:
	case f.Kind != KindPassphrase && f.Kind != KindRecovery:
		return nil, fmt.Errorf("%w: key kind %q", backup.ErrFormatTooNew, f.Kind)
	default:
		return nil, fmt.Errorf("%w: key derivation %q", backup.ErrFormatTooNew, f.KDF.Algorithm)
	}
	data, err := base64.StdEncoding.DecodeString(f.Data)
	if err != nil || len(data) < NonceSize+TagSize {
		return nil, bad("data")
	}
	f.data = data
	return &f, nil
}

// Unwrap opens the key file with a secret of its kind. A secret that does
// not fit gives ErrWrongSecret.
func (f *KeyFile) Unwrap(s Secret) (*MasterKey, error) {
	if s.Kind() != f.Kind {
		return nil, ErrWrongSecret
	}
	kek, err := f.kek(s)
	if err != nil {
		return nil, err
	}
	plain, err := openWith(kek, f.data)
	if err != nil {
		return nil, err
	}
	var k MasterKey
	if err := json.Unmarshal(plain, &k); err != nil {
		return nil, fmt.Errorf("%w: key file: master key", backup.ErrCorrupt)
	}
	return &k, nil
}

// --- recovery kit ---------------------------------------------------------------

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// NewRecoveryKey returns 32 random bytes.
func NewRecoveryKey() ([]byte, error) { return randomBytes(KeySize) }

// FormatRecoveryKey writes a recovery key for people: base32 in groups of
// four, joined by dashes.
func FormatRecoveryKey(k []byte) string {
	s := b32.EncodeToString(k)
	var b strings.Builder
	for i := 0; i < len(s); i += 4 {
		if i > 0 {
			b.WriteByte('-')
		}
		end := i + 4
		if end > len(s) {
			end = len(s)
		}
		b.WriteString(s[i:end])
	}
	return b.String()
}

// ParseRecoveryKey reads a recovery key, ignoring case, spaces and dashes.
func ParseRecoveryKey(s string) ([]byte, error) {
	s = strings.ToUpper(strings.NewReplacer("-", "", " ", "", "\t", "").Replace(strings.TrimSpace(s)))
	k, err := b32.DecodeString(s)
	if err != nil || len(k) != KeySize {
		return nil, errors.New("this is not a recovery key")
	}
	return k, nil
}

// RecoveryKit returns the text of a recovery kit for a repository.
func RecoveryKit(repoID string, key []byte, created time.Time, label string) string {
	var b strings.Builder
	b.WriteString("ArozOS Backup Center recovery kit\n\n")
	if label != "" {
		fmt.Fprintf(&b, "Backup:       %s\n", label)
	}
	fmt.Fprintf(&b, "Repository:   %s\n", repoID)
	fmt.Fprintf(&b, "Created:      %s\n", created.UTC().Format("2006-01-02 15:04 UTC"))
	fmt.Fprintf(&b, "Recovery key: %s\n\n", FormatRecoveryKey(key))
	b.WriteString(`This key opens the encrypted backup above when the passphrase is lost.
Keep it somewhere safe and away from the backup disk: anyone who has it
and the disk can read the backup.

To restore without ArozOS, get the arozbackup tool (it is in the backup's
.arozbackup/tools folder if it was put there, and in every ArozOS release)
and run:

  arozbackup snapshots <backup folder> --recovery-kit <this file>
  arozbackup restore <backup folder> latest --to <folder> --recovery-kit <this file>
`)
	return b.String()
}

// ParseRecoveryKit reads the repository id and the key of a recovery kit.
// A bare recovery key is accepted too, with an empty id.
func ParseRecoveryKit(text string) (repoID string, key []byte, err error) {
	if len(text) > 64<<10 {
		return "", nil, errors.New("this is not a recovery kit")
	}
	var keyLine string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "Repository:"); ok {
			repoID = strings.TrimSpace(v)
		}
		if v, ok := strings.CutPrefix(line, "Recovery key:"); ok {
			keyLine = v
		}
	}
	if keyLine == "" {
		keyLine = text
	}
	key, err = ParseRecoveryKey(keyLine)
	if err != nil {
		return "", nil, errors.New("this is not a recovery kit: no recovery key found")
	}
	return repoID, key, nil
}
