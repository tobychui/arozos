package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
)

// envPassword may hold the passphrase of an encrypted backup.
const envPassword = "AROZBACKUP_PASSWORD"

// errNoSecret: an encrypted backup and no way to ask for its passphrase.
var errNoSecret = errors.New("this backup is encrypted: give -password-file or -recovery-kit, or set " + envPassword)

// secretFlags are the ways to give the key of an encrypted backup.
type secretFlags struct {
	passwordFile string
	recoveryKit  string
}

func addSecretFlags(fs *flag.FlagSet) *secretFlags {
	s := &secretFlags{}
	fs.StringVar(&s.passwordFile, "password-file", "", "read the passphrase of an encrypted backup from the first line of this `file`")
	fs.StringVar(&s.recoveryKit, "recovery-kit", "", "unlock an encrypted backup with its recovery kit `file` (or a file holding just the recovery key)")
	return s
}

// secretHelp is the paragraph commands that read an encrypted backup add
// to their help.
const secretHelp = `
An encrypted backup needs its passphrase or its recovery kit. Give
-password-file or -recovery-kit, set ` + envPassword + `, or type the
passphrase when asked.
`

// promptPassword asks for a passphrase on the terminal. Tests replace it.
var promptPassword = terminalPassword

// fail prints an error and returns its exit code.
func fail(stderr io.Writer, err error) int {
	fmt.Fprintf(stderr, "arozbackup: %v\n", err)
	return exitCode(err)
}

// openRepo opens the versioned backup at location read-only and unlocks it
// when it is encrypted. Close the returned tree when done.
func openRepo(ctx context.Context, location string, sf *secretFlags, stderr io.Writer) (*repo.Repository, backend.Store, error) {
	tree, err := openLocation(ctx, location, stderr)
	if err != nil {
		return nil, nil, err
	}
	r, err := openRepoIn(ctx, tree, location, sf, stderr)
	if err != nil {
		tree.Close()
		return nil, nil, err
	}
	return r, tree, nil
}

// openRepoIn opens the repository in store, unlocking it when sf is not nil.
func openRepoIn(ctx context.Context, store backend.Store, location string, sf *secretFlags, stderr io.Writer) (*repo.Repository, error) {
	r, err := repo.Open(ctx, store)
	if err != nil {
		if errors.Is(err, repo.ErrNotRepository) {
			return nil, fmt.Errorf("%s holds a mirror or sync backup, not versioned backups: its files are plain files you can copy directly (see arozbackup mirror)", location)
		}
		return nil, err
	}
	if !r.Encrypted() || sf == nil {
		return r, nil
	}
	if err := unlockRepo(ctx, r, sf, stderr); err != nil {
		return nil, err
	}
	return r, nil
}

func unlockRepo(ctx context.Context, r *repo.Repository, sf *secretFlags, stderr io.Writer) error {
	sec, id, err := readSecret(r, sf, stderr)
	if err != nil {
		return err
	}
	return sec.unlock(ctx, r, id)
}

// givenSecret is the passphrase or recovery key the user gave.
type givenSecret struct {
	secret crypto.Secret
	what   string
}

// unlock unlocks a repository. id is that of the recovery kit, if any.
func (s givenSecret) unlock(ctx context.Context, r *repo.Repository, id string) error {
	return explainUnlock(r.Unlock(ctx, s.secret, id), s.what)
}

// readSecret reads the secret for a repository from where the flags say, or
// asks for it.
func readSecret(r *repo.Repository, sf *secretFlags, stderr io.Writer) (sec givenSecret, id string, err error) {
	if sf.recoveryKit != "" {
		b, err := readSmallFile(sf.recoveryKit, 64<<10)
		if err != nil {
			return sec, "", err
		}
		id, key, err := crypto.ParseRecoveryKit(string(b))
		if err != nil {
			return sec, "", fmt.Errorf("%s: %w", sf.recoveryKit, err)
		}
		return givenSecret{crypto.Secret{Recovery: key}, "recovery kit"}, id, nil
	}
	var pass string
	switch {
	case sf.passwordFile != "":
		b, err := readSmallFile(sf.passwordFile, 4096)
		if err != nil {
			return sec, "", err
		}
		pass = firstLine(b)
	case os.Getenv(envPassword) != "":
		pass = os.Getenv(envPassword)
	default:
		label := r.Manifest().Label
		if label == "" {
			label = r.ID()
		}
		p, err := promptPassword(stderr, fmt.Sprintf("Passphrase for %q: ", label))
		if err != nil {
			return sec, "", err
		}
		pass = p
	}
	return givenSecret{crypto.Secret{Passphrase: pass}, "passphrase"}, "", nil
}

func explainUnlock(err error, what string) error {
	switch {
	case errors.Is(err, crypto.ErrWrongSecret):
		return fmt.Errorf("wrong %s: it does not unlock this backup", what)
	case errors.Is(err, repo.ErrWrongRepository):
		return errors.New("this recovery kit belongs to another backup")
	}
	return err
}

// readSmallFile reads a file of at most max bytes.
func readSmallFile(name string, max int64) ([]byte, error) {
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("%s is larger than %d bytes", name, max)
	}
	return b, nil
}

// firstLine returns the first line of b without its line ending.
func firstLine(b []byte) string {
	if i := bytes.IndexByte(b, '\n'); i >= 0 {
		b = b[:i]
	}
	return strings.TrimSuffix(string(bytes.TrimPrefix(b, []byte("\xef\xbb\xbf"))), "\r")
}

// findSnapshot resolves a snapshot reference with a clear message.
func findSnapshot(ctx context.Context, r *repo.Repository, ref string) (*repo.Snapshot, error) {
	s, err := r.FindSnapshot(ctx, ref)
	switch {
	case errors.Is(err, repo.ErrNoSnapshot) && ref == "latest":
		return nil, errors.New("this backup holds no snapshot yet")
	case errors.Is(err, repo.ErrNoSnapshot):
		return nil, fmt.Errorf("no snapshot %q: see arozbackup snapshots", ref)
	case errors.Is(err, repo.ErrAmbiguous):
		return nil, fmt.Errorf("%q names more than one snapshot: give more of its id", ref)
	}
	return s, err
}

// stamp writes a time for people, in local time.
func stamp(t time.Time) string {
	return t.Local().Format("2006-01-02 15:04")
}

// snapshotNotes lists what is special about a snapshot.
func snapshotNotes(s *repo.Snapshot) string {
	var n []string
	if s.Pinned {
		n = append(n, "pinned")
	}
	if s.Suspect {
		n = append(n, "suspect")
	}
	if s.Removed != "" {
		n = append(n, "removed")
	}
	return strings.Join(n, ", ")
}

// stringList is a flag that may be given more than once.
type stringList []string

func (l *stringList) String() string     { return strings.Join(*l, ", ") }
func (l *stringList) Set(v string) error { *l = append(*l, v); return nil }
