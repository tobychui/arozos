package backup

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
	"unicode/utf8"

	"imuslab.com/arozos/mod/backup/backend"
)

// Names of the metadata every backup location holds (see FORMAT.md).
const (
	// MetaDir is the folder at the root of every backup location.
	MetaDir = ".arozbackup"
	// ManifestName is the manifest's object name.
	ManifestName = MetaDir + "/manifest.json"
	// MaxManifestSize is the largest manifest a reader accepts.
	MaxManifestSize = 1 << 20
	// FormatName is the value of the manifest's "format" field.
	FormatName = "arozbackup"
)

// Kind is what a backup location holds.
type Kind string

// The kinds of backup locations. A mirror target and a sync target store the
// same layout (plain files, a recycle area and a hash list), so both are
// KindMirror; the manifest's settings say which deletion policy wrote it.
const (
	KindMirror     Kind = "mirror"
	KindRepository Kind = "repository"
	KindParity     Kind = "parity"
)

// Known reports whether this version understands the kind.
func (k Kind) Known() bool {
	switch k {
	case KindMirror, KindRepository, KindParity:
		return true
	}
	return false
}

// Manifest identifies a backup location. It is written once when the
// location is created and changed only by a format upgrade.
type Manifest struct {
	// Format is always FormatName.
	Format string `json:"format"`
	// Version is the format version that created the location.
	Version int `json:"version"`
	// MinReader is the oldest format version that can read the location.
	MinReader int `json:"minReader"`
	// Kind is what the location holds.
	Kind Kind `json:"kind"`
	// ID is 32 lowercase hex characters, random, stable for the life of the
	// location. Hosts use it to recognise a disk wherever it is mounted.
	ID string `json:"id"`
	// Created is when the location was created, in UTC.
	Created time.Time `json:"created"`
	// CreatedBy names the program, such as "arozbackup 0.1.0".
	CreatedBy string `json:"createdBy"`
	// Label is an optional human name, such as the job name.
	Label string `json:"label,omitempty"`
	// Settings are kind-specific (FORMAT.md). Readers ignore what they do
	// not know.
	Settings json.RawMessage `json:"settings,omitempty"`
}

// NewManifest returns a manifest for a new location of the given kind.
func NewManifest(kind Kind, createdBy string) (*Manifest, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, err
	}
	m := &Manifest{
		Format:    FormatName,
		Version:   FormatVersion,
		MinReader: 1,
		Kind:      kind,
		ID:        hex.EncodeToString(id[:]),
		Created:   time.Now().UTC(),
		CreatedBy: createdBy,
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return m, nil
}

// Validate checks a manifest this version can read.
func (m *Manifest) Validate() error {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("%w: manifest: %s", ErrCorrupt, fmt.Sprintf(format, args...))
	}
	switch {
	case m.Format != FormatName:
		return bad("format is %q, not %q", m.Format, FormatName)
	case m.Version < 1:
		return bad("version %d", m.Version)
	case m.MinReader < 1 || m.MinReader > m.Version:
		return bad("minReader %d with version %d", m.MinReader, m.Version)
	case m.MinReader > FormatVersion:
		return fmt.Errorf("%w: needs format %d, this version reads up to %d", ErrFormatTooNew, m.MinReader, FormatVersion)
	case !m.Kind.Known():
		// A new kind always raises MinReader, so an unknown kind here is damage.
		return bad("unknown kind %q", m.Kind)
	case !validID(m.ID):
		return bad("id %q is not 32 lowercase hex characters", m.ID)
	case m.Created.IsZero():
		return bad("no creation time")
	case !validText(m.CreatedBy, 200):
		return bad("createdBy is not short printable text")
	case !validText(m.Label, 200):
		return bad("label is not short printable text")
	}
	if len(m.Settings) > 0 {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(m.Settings, &obj); err != nil {
			return bad("settings is not a JSON object")
		}
	}
	return nil
}

func validID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func validText(s string, max int) bool {
	if len(s) > max || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if r < 32 || r == 0x7f {
			return false
		}
	}
	return true
}

// ReadManifest reads and checks the manifest of a backup location.
//
// It returns ErrNotABackup when there is none, ErrCorrupt when it is damaged,
// and ErrFormatTooNew when a newer version wrote it; in that last case the
// manifest is returned too, so a caller can still say what the location is.
func ReadManifest(ctx context.Context, s backend.Store) (*Manifest, error) {
	rc, err := s.Get(ctx, ManifestName, 0, -1)
	if err != nil {
		if errors.Is(err, backend.ErrNotExist) {
			return nil, fmt.Errorf("%w: %s is missing", ErrNotABackup, ManifestName)
		}
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(rc, MaxManifestSize+1))
	rc.Close()
	if err != nil {
		return nil, err
	}
	return ParseManifest(data)
}

// ParseManifest is ReadManifest for the content of a manifest.
func ParseManifest(data []byte) (*Manifest, error) {
	if len(data) > MaxManifestSize {
		return nil, fmt.Errorf("%w: manifest is larger than %d bytes", ErrCorrupt, MaxManifestSize)
	}

	// Read the version fields first: a future version may change the type
	// of other fields, which must give "too new", not "damaged".
	var probe struct {
		Format    string `json:"format"`
		Version   int    `json:"version"`
		MinReader int    `json:"minReader"`
		Kind      Kind   `json:"kind"`
		ID        string `json:"id"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return nil, fmt.Errorf("%w: manifest: %v", ErrCorrupt, err)
	}
	if probe.Format != FormatName {
		return nil, fmt.Errorf("%w: manifest format is %q, not %q", ErrCorrupt, probe.Format, FormatName)
	}
	if probe.MinReader > FormatVersion && probe.MinReader <= probe.Version {
		m := &Manifest{Format: probe.Format, Version: probe.Version, MinReader: probe.MinReader, Kind: probe.Kind, ID: probe.ID}
		_ = json.Unmarshal(data, m) // best effort, for display only
		return m, fmt.Errorf("%w: needs format %d, this version reads up to %d", ErrFormatTooNew, probe.MinReader, FormatVersion)
	}

	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("%w: manifest: %v", ErrCorrupt, err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// WriteManifest validates m and writes it, replacing any manifest already
// there. Callers creating a location should check first that it has none.
func WriteManifest(ctx context.Context, s backend.Store, m *Manifest) error {
	if err := m.Validate(); err != nil {
		return err
	}
	if m.Version > FormatVersion {
		return fmt.Errorf("%w: cannot write format %d", ErrFormatTooNew, m.Version)
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return s.Put(ctx, ManifestName, bytes.NewReader(data), int64(len(data)))
}
