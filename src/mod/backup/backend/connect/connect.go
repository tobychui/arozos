// Package connect opens a backup location on a server by its kind, for the
// arozbackup command and the ArozOS manager, so neither has to know every
// protocol package.
package connect

import (
	"context"
	"errors"
	"fmt"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/ftp"
	"imuslab.com/arozos/mod/backup/backend/remote"
	"imuslab.com/arozos/mod/backup/backend/s3"
	"imuslab.com/arozos/mod/backup/backend/sftp"
	"imuslab.com/arozos/mod/backup/backend/smb"
	"imuslab.com/arozos/mod/backup/backend/webdav"
)

// ErrNotTree is returned by Tree for object stores (S3), which hold
// versioned backups only.
var ErrNotTree = errors.New("this location keeps objects, not folders: it can hold versioned backups, but not mirror or sync backups")

// Open connects to the location. SFTP, SMB, FTP and WebDAV give a
// *remote.Tree (a backend.Tree), S3 a backend.Store. The folder is not
// checked or made: see Prepare.
func Open(ctx context.Context, cfg remote.Config, sec remote.Secret, opts remote.Options) (backend.Store, error) {
	switch cfg.Kind() {
	case remote.SFTP:
		return sftp.Open(ctx, cfg, sec, opts)
	case remote.SMB:
		return smb.Open(ctx, cfg, sec, opts)
	case remote.FTP:
		return ftp.Open(ctx, cfg, sec, opts)
	case remote.WebDAV:
		return webdav.Open(ctx, cfg, sec, opts)
	case remote.S3:
		return s3.Open(ctx, cfg, sec, opts)
	}
	return nil, fmt.Errorf("unknown kind of server %q", cfg.Scheme)
}

// Prepare checks that the folder of an opened location exists, making it
// when create is set. Buckets have no folders and always pass.
func Prepare(ctx context.Context, s backend.Store, create bool) error {
	if t, ok := s.(*remote.Tree); ok {
		return t.EnsureRoot(ctx, create)
	}
	return nil
}

// Tree returns the location as a Tree, or ErrNotTree.
func Tree(s backend.Store) (backend.Tree, error) {
	if t, ok := s.(backend.Tree); ok {
		return t, nil
	}
	return nil, ErrNotTree
}

// HostKey reads an SFTP server's host key without signing in, for a user
// to confirm before it is saved in Config.HostKey.
func HostKey(ctx context.Context, cfg remote.Config, opts remote.Options) (algorithm, fingerprint string, err error) {
	return sftp.HostKey(ctx, cfg, opts)
}

// KeepsTimes reports whether mirror and sync backups can use the location:
// they need folders and modification times.
func KeepsTimes(s backend.Store) bool {
	t, ok := s.(backend.Tree)
	return ok && t.Capabilities().Directories && t.Capabilities().ModTimePrecision > 0
}
