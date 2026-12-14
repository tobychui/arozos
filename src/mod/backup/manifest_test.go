package backup

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
)

func newStore(t *testing.T) backend.Tree {
	t.Helper()
	tree, err := local.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tree.Close() })
	return tree
}

func putRaw(t *testing.T, s backend.Store, data string) {
	t.Helper()
	if err := s.Put(context.Background(), ManifestName, strings.NewReader(data), int64(len(data))); err != nil {
		t.Fatal(err)
	}
}

func TestManifestRoundTrip(t *testing.T) {
	ctx := context.Background()
	s := newStore(t)
	m, err := NewManifest(KindRepository, "arozbackup test")
	if err != nil {
		t.Fatal(err)
	}
	m.Label = "Nightly photos"
	m.Settings = json.RawMessage(`{"chunker":"fastcdc"}`)
	if err := WriteManifest(ctx, s, m); err != nil {
		t.Fatal(err)
	}
	got, err := ReadManifest(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != m.ID || got.Kind != KindRepository || got.Label != "Nightly photos" ||
		got.Version != FormatVersion || got.MinReader != 1 || !got.Created.Equal(m.Created) {
		t.Fatalf("read back %+v, wrote %+v", got, m)
	}
}

func TestNewManifestIDs(t *testing.T) {
	a, err := NewManifest(KindMirror, "x")
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewManifest(KindMirror, "x")
	if err != nil {
		t.Fatal(err)
	}
	if a.ID == b.ID || !validID(a.ID) {
		t.Fatalf("ids %q and %q", a.ID, b.ID)
	}
	if a.Created.Location() != time.UTC {
		t.Fatalf("Created is not UTC: %v", a.Created)
	}
	if _, err := NewManifest(Kind("toaster"), "x"); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("NewManifest(unknown kind) = %v, want ErrCorrupt", err)
	}
}

func TestReadManifestMissing(t *testing.T) {
	if _, err := ReadManifest(context.Background(), newStore(t)); !errors.Is(err, ErrNotABackup) {
		t.Fatalf("ReadManifest on an empty folder = %v, want ErrNotABackup", err)
	}
}

const goodID = "0123456789abcdef0123456789abcdef"

func manifestJSON(fields map[string]any) string {
	base := map[string]any{
		"format": "arozbackup", "version": 1, "minReader": 1, "kind": "mirror",
		"id": goodID, "created": "2026-12-14T10:00:00Z", "createdBy": "test",
	}
	for k, v := range fields {
		if v == nil {
			delete(base, k)
			continue
		}
		base[k] = v
	}
	b, _ := json.Marshal(base)
	return string(b)
}

func TestReadManifestRejects(t *testing.T) {
	tests := []struct {
		name string
		data string
		want error
	}{
		{"valid", manifestJSON(nil), nil},
		{"unknown fields are ignored", manifestJSON(map[string]any{"futureField": []int{1, 2}}), nil},
		{"not JSON", "{oops", ErrCorrupt},
		{"byte order mark", "\xef\xbb\xbf" + manifestJSON(nil), ErrCorrupt},
		{"other format", manifestJSON(map[string]any{"format": "restic"}), ErrCorrupt},
		{"version 0", manifestJSON(map[string]any{"version": 0, "minReader": 0}), ErrCorrupt},
		{"minReader above version", manifestJSON(map[string]any{"minReader": 2}), ErrCorrupt},
		{"unknown kind", manifestJSON(map[string]any{"kind": "toaster"}), ErrCorrupt},
		{"short id", manifestJSON(map[string]any{"id": "abc"}), ErrCorrupt},
		{"uppercase id", manifestJSON(map[string]any{"id": strings.ToUpper(goodID)}), ErrCorrupt},
		{"no created", manifestJSON(map[string]any{"created": nil}), ErrCorrupt},
		{"control character", manifestJSON(map[string]any{"label": "a\nb"}), ErrCorrupt},
		{"settings not an object", manifestJSON(map[string]any{"settings": []int{1}}), ErrCorrupt},
		{"newer reader needed", manifestJSON(map[string]any{"version": 3, "minReader": 2, "kind": "hologram"}), ErrFormatTooNew},
		{"newer reader, other field types", manifestJSON(map[string]any{"version": 2, "minReader": 2, "created": map[string]int{"y": 2030}}), ErrFormatTooNew},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newStore(t)
			putRaw(t, s, tt.data)
			m, err := ReadManifest(context.Background(), s)
			if tt.want == nil {
				if err != nil {
					t.Fatalf("ReadManifest = %v", err)
				}
				return
			}
			if !errors.Is(err, tt.want) {
				t.Fatalf("ReadManifest = %v, want %v", err, tt.want)
			}
			if errors.Is(err, ErrFormatTooNew) && (m == nil || m.MinReader < 2) {
				t.Fatalf("too-new manifest not returned for display: %+v", m)
			}
		})
	}
}

func TestReadManifestTooLarge(t *testing.T) {
	s := newStore(t)
	big := manifestJSON(map[string]any{"settings": map[string]string{"pad": strings.Repeat("x", MaxManifestSize)}})
	putRaw(t, s, big)
	if _, err := ReadManifest(context.Background(), s); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("ReadManifest(oversized) = %v, want ErrCorrupt", err)
	}
}

func TestWriteManifestValidates(t *testing.T) {
	ctx := context.Background()
	s := newStore(t)
	m, err := NewManifest(KindMirror, "x")
	if err != nil {
		t.Fatal(err)
	}
	m.ID = "not hex"
	if err := WriteManifest(ctx, s, m); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("WriteManifest(bad id) = %v, want ErrCorrupt", err)
	}
	if _, err := ReadManifest(ctx, s); !errors.Is(err, ErrNotABackup) {
		t.Fatalf("an invalid manifest was written: %v", err)
	}
	m2, _ := NewManifest(KindMirror, "x")
	m2.Version, m2.MinReader = FormatVersion+1, FormatVersion+1
	if err := WriteManifest(ctx, s, m2); !errors.Is(err, ErrFormatTooNew) {
		t.Fatalf("WriteManifest(future version) = %v, want ErrFormatTooNew", err)
	}
}

func TestKindKnown(t *testing.T) {
	for _, k := range []Kind{KindMirror, KindRepository, KindParity} {
		if !k.Known() {
			t.Errorf("%q not known", k)
		}
	}
	if Kind("other").Known() {
		t.Errorf("unknown kind reported as known")
	}
}
