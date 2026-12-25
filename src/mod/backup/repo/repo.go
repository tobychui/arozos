// Package repo is the versioned backup kind (FORMAT.md 6.2): a
// deduplicated store of snapshots in any backend.Store. It creates and
// opens repositories, runs backups, browses and restores snapshots, applies
// retention, prunes with a deletion delay and checks for damage.
//
// Writers take the location's lock; readers do not, because nothing a
// snapshot needs is deleted before the deletion delay has passed.
package repo

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	backup "imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/internal/runner"
	"imuslab.com/arozos/mod/backup/lock"
	"imuslab.com/arozos/mod/backup/repo/chunker"
	"imuslab.com/arozos/mod/backup/repo/crypto"
	"imuslab.com/arozos/mod/backup/repo/index"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

// Encryption settings.
const (
	EncryptionNone = "none"
	EncryptionAES  = "aes-256-gcm"
)

// Folders of a repository, below the location's root.
const (
	keysDir     = backup.MetaDir + "/keys/"
	dataDir     = backup.MetaDir + "/data/"
	indexDir    = backup.MetaDir + "/index/"
	snapshotDir = backup.MetaDir + "/snapshots/"
	pinDir      = backup.MetaDir + "/pins/"
	trashDir    = backup.MetaDir + "/trash/"
)

// Largest data of each kind of object (FORMAT.md 6.2.2).
const (
	maxTree     = 256 << 20
	maxSnapshot = 16 << 20
	maxSmall    = 16 << 20 // pins and trash lists
)

// DefaultPackSize is the size packs aim for.
const DefaultPackSize = 16 << 20

// Errors of this package. Compare with errors.Is.
var (
	// ErrNotRepository: the location holds another kind of backup.
	ErrNotRepository = errors.New("this backup location does not hold versioned backups")
	// ErrExists: Create on a location that already holds a backup.
	ErrExists = errors.New("this location already holds a backup")
	// ErrNotEmpty: Create on a folder with other files, without AllowNonEmpty.
	ErrNotEmpty = errors.New("the folder is not empty")
	// ErrLocked: the repository is encrypted and Unlock has not been called.
	ErrLocked = errors.New("this backup is encrypted; its passphrase or recovery kit is needed")
	// ErrNoSnapshot: no snapshot matches.
	ErrNoSnapshot = errors.New("no such snapshot")
	// ErrAmbiguous: a short snapshot id matches more than one snapshot.
	ErrAmbiguous = errors.New("more than one snapshot starts with this id")
	// ErrNotFound: a path is not in the snapshot.
	ErrNotFound = errors.New("not in this snapshot")
	// ErrPinned: a pinned snapshot cannot be removed.
	ErrPinned = errors.New("the snapshot is pinned")
	// ErrWrongRepository: a recovery kit made for another repository.
	ErrWrongRepository = errors.New("this recovery kit belongs to another backup")
)

// ChunkerSettings are the chunker part of Settings.
type ChunkerSettings struct {
	Algorithm string `json:"algorithm"`
	chunker.Params
}

// Settings are stored in the manifest (FORMAT.md 6.2.1).
type Settings struct {
	Encryption  string          `json:"encryption"`
	Compression string          `json:"compression"`
	Chunker     ChunkerSettings `json:"chunker"`
	PackSize    int             `json:"packSize"`
}

// DefaultSettings are the settings of a new repository.
func DefaultSettings(encrypted bool) Settings {
	s := Settings{
		Encryption:  EncryptionNone,
		Compression: "zstd",
		Chunker:     ChunkerSettings{Algorithm: "fastcdc", Params: chunker.Default},
		PackSize:    DefaultPackSize,
	}
	if encrypted {
		s.Encryption = EncryptionAES
	}
	return s
}

// Validate checks settings read from a manifest.
func (s Settings) Validate() error {
	bad := func(format string, args ...any) error {
		return fmt.Errorf("%w: repository settings: %s", backup.ErrCorrupt, fmt.Sprintf(format, args...))
	}
	switch s.Encryption {
	case EncryptionNone, EncryptionAES:
	default:
		return fmt.Errorf("%w: encryption %q", backup.ErrFormatTooNew, s.Encryption)
	}
	if s.Compression != "zstd" {
		return fmt.Errorf("%w: compression %q", backup.ErrFormatTooNew, s.Compression)
	}
	if s.Chunker.Algorithm != "fastcdc" {
		return fmt.Errorf("%w: chunker %q", backup.ErrFormatTooNew, s.Chunker.Algorithm)
	}
	if err := s.Chunker.Params.Validate(); err != nil {
		return bad("%v", err)
	}
	if s.PackSize < 1<<20 || s.PackSize > 256<<20 {
		return bad("pack size %d", s.PackSize)
	}
	return nil
}

// Repository is an opened repository.
type Repository struct {
	store    backend.Store
	manifest *backup.Manifest
	settings Settings

	mu     sync.Mutex
	codec  *crypto.Codec
	key    *crypto.MasterKey
	cutter *chunker.Cutter
	idx    *index.Index
	// idxFiles are the index files idx was loaded from, plus those written
	// since; a prune replaces them all.
	idxFiles map[pack.ID]bool
	idxBad   []string // index files that could not be read
	trees    *treeCache
}

// CreateOptions tune Create.
type CreateOptions struct {
	// Label is a human name stored in the manifest, such as the job name.
	Label string
	// CreatedBy names the program; default "arozbackup <version>".
	CreatedBy string
	// Passphrase encrypts the repository; "" leaves it unencrypted.
	Passphrase string
	// Argon2 sets the passphrase's cost; zero takes crypto.DefaultArgon2.
	Argon2 crypto.Argon2Params
	// Chunker and PackSize; zero values take the defaults.
	Chunker  chunker.Params
	PackSize int
	// AllowNonEmpty lets the repository start in a folder with other
	// files. They are left alone.
	AllowNonEmpty bool
	// Clock returns the time; nil uses time.Now.
	Clock func() time.Time
}

// Created is what Create returns.
type Created struct {
	Repo *Repository
	// RecoveryKey and RecoveryKit are set for encrypted repositories. The
	// kit is the text to give the owner; neither is stored anywhere.
	RecoveryKey []byte
	RecoveryKit string
}

// Create makes a new repository in store.
func Create(ctx context.Context, store backend.Store, opts CreateOptions) (*Created, error) {
	if _, err := backup.ReadManifest(ctx, store); !errors.Is(err, backup.ErrNotABackup) {
		if err == nil || errors.Is(err, backup.ErrFormatTooNew) || errors.Is(err, backup.ErrCorrupt) {
			return nil, ErrExists
		}
		return nil, err
	}
	if !opts.AllowNonEmpty {
		if name, err := firstOther(ctx, store); err != nil {
			return nil, err
		} else if name != "" {
			return nil, fmt.Errorf("%w: it holds %q", ErrNotEmpty, name)
		}
	}
	now := time.Now
	if opts.Clock != nil {
		now = opts.Clock
	}
	s := DefaultSettings(opts.Passphrase != "")
	if opts.Chunker != (chunker.Params{}) {
		s.Chunker.Params = opts.Chunker
	}
	if opts.PackSize != 0 {
		s.PackSize = opts.PackSize
	}
	if err := s.Validate(); err != nil {
		return nil, err
	}
	if opts.CreatedBy == "" {
		opts.CreatedBy = "arozbackup " + backup.Version
	}
	m, err := backup.NewManifest(backup.KindRepository, opts.CreatedBy)
	if err != nil {
		return nil, err
	}
	m.Label = opts.Label
	m.Settings, err = json.Marshal(s)
	if err != nil {
		return nil, err
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	r := &Repository{store: store, manifest: m, settings: s, trees: newTreeCache()}
	out := &Created{Repo: r}
	if opts.Passphrase != "" {
		if err := crypto.CheckPassphrase(opts.Passphrase); err != nil {
			return nil, err
		}
		k, err := crypto.NewMasterKey()
		if err != nil {
			return nil, err
		}
		params := opts.Argon2
		if params == (crypto.Argon2Params{}) {
			params = crypto.DefaultArgon2
		}
		pf, err := crypto.WrapPassphrase(k, opts.Passphrase, params, now())
		if err != nil {
			return nil, err
		}
		rk, err := crypto.NewRecoveryKey()
		if err != nil {
			return nil, err
		}
		rf, err := crypto.WrapRecovery(k, rk, now())
		if err != nil {
			return nil, err
		}
		for _, f := range [][]byte{pf, rf} {
			if _, err := r.putObject(ctx, keysDir, ".key", f, nil); err != nil {
				return nil, err
			}
		}
		if err := r.setKey(k); err != nil {
			return nil, err
		}
		out.RecoveryKey = rk
		out.RecoveryKit = crypto.RecoveryKit(m.ID, rk, now(), m.Label)
	} else if err := r.setKey(nil); err != nil {
		return nil, err
	}
	if err := backup.WriteReadme(ctx, store); err != nil {
		return nil, err
	}
	// The manifest goes last: a location counts as created once it is there.
	if err := backup.WriteManifest(ctx, store, m); err != nil {
		return nil, err
	}
	return out, nil
}

// firstOther returns the first name in the store's top folder that is not
// the .arozbackup folder.
func firstOther(ctx context.Context, store backend.Store) (string, error) {
	if t, ok := store.(backend.Tree); ok {
		entries, err := t.ReadDir(ctx, "")
		if err != nil {
			return "", err
		}
		for _, e := range entries {
			if e.Name != backup.MetaDir {
				return e.Name, nil
			}
		}
		return "", nil
	}
	errFound := errors.New("found")
	var name string
	err := store.List(ctx, "", func(i backend.Info) error {
		if !strings.HasPrefix(i.Name, backup.MetaDir+"/") {
			name = i.Name
			return errFound
		}
		return nil
	})
	if err != nil && !errors.Is(err, errFound) {
		return "", err
	}
	return name, nil
}

// Open opens a repository. An encrypted one must be unlocked before its
// content can be read; its objects can still be checked against their
// names (Check).
func Open(ctx context.Context, store backend.Store) (*Repository, error) {
	m, err := backup.ReadManifest(ctx, store)
	if err != nil {
		return nil, err
	}
	if m.Kind != backup.KindRepository {
		return nil, fmt.Errorf("%w: it is a %s", ErrNotRepository, m.Kind)
	}
	var s Settings
	if err := json.Unmarshal(m.Settings, &s); err != nil {
		return nil, fmt.Errorf("%w: repository settings are not JSON", backup.ErrCorrupt)
	}
	if err := s.Validate(); err != nil {
		return nil, err
	}
	r := &Repository{store: store, manifest: m, settings: s, trees: newTreeCache()}
	if s.Encryption == EncryptionNone {
		if err := r.setKey(nil); err != nil {
			return nil, err
		}
	}
	return r, nil
}

func (r *Repository) setKey(k *crypto.MasterKey) error {
	codec, err := crypto.NewCodec(k)
	if err != nil {
		return err
	}
	var seed [32]byte
	if k != nil {
		seed = k.Chunker
	}
	cutter, err := chunker.NewCutter(r.settings.Chunker.Params, chunker.NewGear(seed))
	if err != nil {
		return err
	}
	r.mu.Lock()
	r.codec, r.key, r.cutter = codec, k, cutter
	r.mu.Unlock()
	return nil
}

// Unlock opens an encrypted repository with a passphrase or a recovery
// key. A recovery kit carries the repository id; pass it as kitRepo to have
// a kit for another repository refused, or "" to skip that check.
func (r *Repository) Unlock(ctx context.Context, s crypto.Secret, kitRepo string) error {
	if !r.Encrypted() {
		return nil
	}
	if kitRepo != "" && kitRepo != r.manifest.ID {
		return ErrWrongRepository
	}
	keys, err := r.keyFiles(ctx)
	if err != nil {
		return err
	}
	for _, kf := range keys {
		if kf.file.Kind != s.Kind() {
			continue
		}
		k, err := kf.file.Unwrap(s)
		if errors.Is(err, crypto.ErrWrongSecret) {
			continue
		}
		if err != nil {
			return err
		}
		return r.setKey(k)
	}
	return crypto.ErrWrongSecret
}

// Store returns the store the repository lives in.
func (r *Repository) Store() backend.Store { return r.store }

// Manifest returns the manifest.
func (r *Repository) Manifest() *backup.Manifest { return r.manifest }

// Settings returns the settings.
func (r *Repository) Settings() Settings { return r.settings }

// ID returns the repository's id.
func (r *Repository) ID() string { return r.manifest.ID }

// Encrypted reports whether the repository is encrypted.
func (r *Repository) Encrypted() bool { return r.settings.Encryption != EncryptionNone }

// Unlocked reports whether the content can be read.
func (r *Repository) Unlocked() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.codec != nil
}

func (r *Repository) getCodec() (*crypto.Codec, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.codec == nil {
		return nil, ErrLocked
	}
	return r.codec, nil
}

func (r *Repository) lock(ctx context.Context, opts *backup.Options, op string) (*lock.Lock, error) {
	lo := lock.Options{Op: op, Host: opts.HostName(), Clock: opts.Now}
	if opts != nil {
		lo.Settle = opts.LockWait
	}
	l, err := lock.Acquire(ctx, r.store, lo)
	if err != nil {
		return nil, err
	}
	if tc, ok := r.store.(backend.TempCleaner); ok {
		if _, err := tc.CleanTemp(ctx, 24*time.Hour); err != nil {
			opts.Log().Warn("could not remove leftovers of an interrupted run", "err", err)
		}
	}
	return l, nil
}

// --- objects ---------------------------------------------------------------------

func objectName(dir, ext string, id pack.ID) string {
	if dir == dataDir {
		s := id.String()
		return dataDir + s[:2] + "/" + s + ext
	}
	return dir + id.String() + ext
}

// idFromName reads the id out of an object name with the given extension.
func idFromName(name, ext string) (pack.ID, bool) {
	base := name[strings.LastIndexByte(name, '/')+1:]
	s, ok := strings.CutSuffix(base, ext)
	if !ok {
		return pack.ID{}, false
	}
	id, err := pack.ParseID(s)
	return id, err == nil
}

// putObject stores a content-addressed object and returns its id.
func (r *Repository) putObject(ctx context.Context, dir, ext string, data []byte, lim *runner.Limiter) (pack.ID, error) {
	id := pack.ID(sha256.Sum256(data))
	var rd io.Reader = bytes.NewReader(data)
	rd = lim.Reader(ctx, rd)
	return id, r.store.Put(ctx, objectName(dir, ext, id), rd, int64(len(data)))
}

// getAll reads a whole object, refusing more than max bytes.
func (r *Repository) getAll(ctx context.Context, name string, max int64) ([]byte, error) {
	rc, err := r.store.Get(ctx, name, 0, -1)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	b, err := io.ReadAll(io.LimitReader(rc, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("%w: %s is larger than %d bytes", backup.ErrCorrupt, name, max)
	}
	return b, nil
}

// getObject reads a content-addressed object and checks it against its id.
func (r *Repository) getObject(ctx context.Context, dir, ext string, id pack.ID, max int64) ([]byte, error) {
	name := objectName(dir, ext, id)
	b, err := r.getAll(ctx, name, max)
	if err != nil {
		return nil, err
	}
	if pack.ID(sha256.Sum256(b)) != id {
		return nil, fmt.Errorf("%w: %s does not match its name", backup.ErrCorrupt, name)
	}
	return b, nil
}

// putBox seals data and stores it as a content-addressed object.
func (r *Repository) putBox(ctx context.Context, dir, ext string, data []byte) (pack.ID, error) {
	c, err := r.getCodec()
	if err != nil {
		return pack.ID{}, err
	}
	box, err := c.Seal(data, true)
	if err != nil {
		return pack.ID{}, err
	}
	return r.putObject(ctx, dir, ext, box, nil)
}

// getBox reads a content-addressed box and opens it.
func (r *Repository) getBox(ctx context.Context, dir, ext string, id pack.ID, max int) ([]byte, error) {
	c, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	box, err := r.getObject(ctx, dir, ext, id, int64(max)+crypto.Overhead)
	if err != nil {
		return nil, err
	}
	return c.Open(box, max)
}

// putNamedBox seals data into an object with a fixed name (pins, trash
// lists).
func (r *Repository) putNamedBox(ctx context.Context, name string, data []byte) error {
	c, err := r.getCodec()
	if err != nil {
		return err
	}
	box, err := c.Seal(data, true)
	if err != nil {
		return err
	}
	return r.store.Put(ctx, name, bytes.NewReader(box), int64(len(box)))
}

func (r *Repository) getNamedBox(ctx context.Context, name string) ([]byte, error) {
	c, err := r.getCodec()
	if err != nil {
		return nil, err
	}
	box, err := r.getAll(ctx, name, maxSmall+crypto.Overhead)
	if err != nil {
		return nil, err
	}
	return c.Open(box, maxSmall)
}

// listIDs lists the content-addressed objects of a folder. Names that are
// not ids are skipped.
func (r *Repository) listIDs(ctx context.Context, dir, ext string, fn func(pack.ID, backend.Info) error) error {
	return r.store.List(ctx, dir, func(i backend.Info) error {
		if id, ok := idFromName(i.Name, ext); ok {
			return fn(id, i)
		}
		return nil
	})
}

// --- keys ------------------------------------------------------------------------

type keyFile struct {
	id   pack.ID
	file *crypto.KeyFile
}

func (r *Repository) keyFiles(ctx context.Context) ([]keyFile, error) {
	var ids []pack.ID
	if err := r.listIDs(ctx, keysDir, ".key", func(id pack.ID, _ backend.Info) error {
		ids = append(ids, id)
		return nil
	}); err != nil {
		return nil, err
	}
	var out []keyFile
	var firstErr error
	for _, id := range ids {
		b, err := r.getObject(ctx, keysDir, ".key", id, crypto.MaxKeyFile)
		if err == nil {
			var f *crypto.KeyFile
			if f, err = crypto.ParseKeyFile(b); err == nil {
				out = append(out, keyFile{id: id, file: f})
				continue
			}
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if len(out) == 0 {
		if firstErr != nil {
			return nil, firstErr
		}
		return nil, fmt.Errorf("%w: an encrypted repository with no keys", backup.ErrCorrupt)
	}
	return out, nil
}

// KeyInfo describes one key file.
type KeyInfo struct {
	ID      string    `json:"id"`
	Kind    string    `json:"kind"`
	Created time.Time `json:"created"`
}

// Keys lists the key files of an encrypted repository.
func (r *Repository) Keys(ctx context.Context) ([]KeyInfo, error) {
	if !r.Encrypted() {
		return nil, nil
	}
	kfs, err := r.keyFiles(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]KeyInfo, len(kfs))
	for i, k := range kfs {
		out[i] = KeyInfo{ID: k.id.String(), Kind: k.file.Kind, Created: k.file.Created}
	}
	return out, nil
}

// replaceKeys writes a new key file of a kind, then removes the other key
// files of that kind.
func (r *Repository) replaceKeys(ctx context.Context, opts *backup.Options, kind string, file []byte) error {
	if !r.Encrypted() {
		return errors.New("this backup is not encrypted")
	}
	l, err := r.lock(ctx, opts, "key")
	if err != nil {
		return err
	}
	defer l.Release(context.WithoutCancel(ctx))
	old, err := r.keyFiles(ctx)
	if err != nil {
		return err
	}
	id, err := r.putObject(ctx, keysDir, ".key", file, nil)
	if err != nil {
		return err
	}
	for _, k := range old {
		if k.file.Kind == kind && k.id != id {
			if err := r.store.Delete(ctx, objectName(keysDir, ".key", k.id)); err != nil {
				return err
			}
		}
	}
	if err := r.syncKeyCopies(ctx); err != nil {
		return fmt.Errorf("the second copy of the old key could not be removed, so it still works: %w", err)
	}
	return nil
}

// ChangePassphrase sets a new passphrase. The old one stops working; the
// recovery kit keeps working. The repository must be unlocked.
func (r *Repository) ChangePassphrase(ctx context.Context, opts *backup.Options, passphrase string, params crypto.Argon2Params) error {
	r.mu.Lock()
	k := r.key
	r.mu.Unlock()
	if k == nil {
		return ErrLocked
	}
	if params == (crypto.Argon2Params{}) {
		params = crypto.DefaultArgon2
	}
	f, err := crypto.WrapPassphrase(k, passphrase, params, opts.Now())
	if err != nil {
		return err
	}
	return r.replaceKeys(ctx, opts, crypto.KindPassphrase, f)
}

// NewRecoveryKit makes a new recovery key and returns it with the text of
// its kit. Earlier recovery kits stop working. The repository must be
// unlocked.
func (r *Repository) NewRecoveryKit(ctx context.Context, opts *backup.Options) ([]byte, string, error) {
	r.mu.Lock()
	k := r.key
	r.mu.Unlock()
	if k == nil {
		return nil, "", ErrLocked
	}
	rk, err := crypto.NewRecoveryKey()
	if err != nil {
		return nil, "", err
	}
	f, err := crypto.WrapRecovery(k, rk, opts.Now())
	if err != nil {
		return nil, "", err
	}
	if err := r.replaceKeys(ctx, opts, crypto.KindRecovery, f); err != nil {
		return nil, "", err
	}
	return rk, crypto.RecoveryKit(r.manifest.ID, rk, opts.Now(), r.manifest.Label), nil
}
