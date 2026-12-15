package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/connect"
	"imuslab.com/arozos/mod/backup/backend/local"
	"imuslab.com/arozos/mod/backup/backend/remote"
)

// Environment variables for locations on servers. Secrets never go on the
// command line, where the shell history and other users' process lists
// would see them.
const (
	envTargetPassword = "AROZBACKUP_TARGET_PASSWORD"    // the account's password (S3: the secret key)
	envSSHKey         = "AROZBACKUP_SSH_KEY"            // file of an SSH private key
	envSSHPassphrase  = "AROZBACKUP_SSH_KEY_PASSPHRASE" // its passphrase
	envHostKey        = "AROZBACKUP_HOST_KEY"           // SHA256:... of the SFTP server's key
	envCertPin        = "AROZBACKUP_CERT_PIN"           // SHA-256 of a self-signed certificate
)

// locationHelp explains locations in the command's help.
const locationHelp = `A location is the folder that contains the .arozbackup folder, for example
D:\Backup on Windows or /mnt/usb/backup on Linux and macOS, or a server:

  sftp://user@host:22/srv/backup      (/~/backup for the home folder)
  smb://DOMAIN;user@host/share/folder
  ftp://user@host/backup              ftps:// encrypts (port 990: implicit TLS)
  webdav://user@host/path             webdavs:// for HTTPS
  s3://ACCESSKEY@endpoint/bucket/prefix?region=eu-west-1   (s3+http:// without TLS)

Passwords are asked for, or read from ` + envTargetPassword + ` (S3 also reads
AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY). For SSH keys set ` + envSSHKey + `
to the key file. A new server key or self-signed certificate is shown for
you to confirm; to accept it without asking, add ?hostkey=SHA256:... or
?certpin=... to the location, or set ` + envHostKey + ` or ` + envCertPin + `.
`

// openLocation opens a backup location read-only.
func openLocation(ctx context.Context, spec string, stderr io.Writer) (backend.Store, error) {
	s, err := openAny(ctx, spec, stderr)
	if err != nil {
		return nil, err
	}
	if t, ok := s.(backend.Tree); ok {
		return backend.ReadOnlyTree(t), nil
	}
	return backend.ReadOnlyStore(s), nil
}

// openWritable opens a backup location for the few commands that write to
// it.
func openWritable(ctx context.Context, spec string, stderr io.Writer) (backend.Store, error) {
	return openAny(ctx, spec, stderr)
}

// treeOf returns a location with folders, which mirror backups need.
func treeOf(s backend.Store, spec string) (backend.Tree, error) {
	t, err := connect.Tree(s)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", spec, err)
	}
	return t, nil
}

func openAny(ctx context.Context, spec string, stderr io.Writer) (backend.Store, error) {
	if spec == "" {
		return nil, fmt.Errorf("no location given")
	}
	if remote.IsURL(spec) {
		return openRemote(ctx, spec, stderr)
	}
	fi, err := os.Stat(spec)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%s does not exist", spec)
		}
		return nil, err
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("%s is a file: give the folder that contains the .arozbackup folder", spec)
	}
	return local.Open(spec)
}

// openRemote connects to a server, asking for what the location does not
// say: the password, and whether to trust a key or certificate seen for
// the first time.
func openRemote(ctx context.Context, spec string, stderr io.Writer) (backend.Store, error) {
	cfg, err := remote.ParseURL(spec)
	if err != nil {
		return nil, err
	}
	if cfg.HostKey == "" {
		cfg.HostKey = strings.TrimSpace(os.Getenv(envHostKey))
	}
	if cfg.CertPin == "" {
		cfg.CertPin = strings.TrimSpace(os.Getenv(envCertPin))
	}
	if cfg.Kind() == remote.S3 && cfg.User == "" {
		cfg.User = os.Getenv("AWS_ACCESS_KEY_ID")
	}
	sec, err := remoteSecret(cfg, stderr)
	if err != nil {
		return nil, err
	}
	for attempt := 0; ; attempt++ {
		s, err := connect.Open(ctx, cfg, sec, remote.Options{})
		if err == nil {
			if err = connect.Prepare(ctx, s, false); err != nil {
				s.Close()
				return nil, err
			}
			return s, nil
		}
		var hk *remote.HostKeyError
		var ce *remote.CertificateError
		switch {
		case attempt > 0:
		case errors.As(err, &hk) && hk.Expected == "":
			q := fmt.Sprintf("The server's host key is %s %s.\nCompare it with the server's own (ssh-keygen -lf on its host key). Trust it?", hk.Algorithm, hk.Fingerprint)
			if confirm(stderr, q) {
				cfg.HostKey = hk.Fingerprint
				continue
			}
			return nil, fmt.Errorf("%w; to trust it, add ?hostkey=%s to the location or set %s", err, hk.Fingerprint, envHostKey)
		case errors.As(err, &ce) && ce.Pinned == "":
			q := fmt.Sprintf("The server's certificate (%s) is not signed by an authority this computer trusts.\nIts SHA-256 fingerprint is %s. Trust it?", ce.Subject, ce.Fingerprint)
			if confirm(stderr, q) {
				cfg.CertPin = ce.Fingerprint
				continue
			}
			return nil, fmt.Errorf("%w; to trust it, add ?certpin=%s to the location or set %s", err, ce.Fingerprint, envCertPin)
		}
		return nil, err
	}
}

// remoteSecret collects the account's secret from the environment, or asks.
func remoteSecret(cfg remote.Config, stderr io.Writer) (remote.Secret, error) {
	var sec remote.Secret
	if file := os.Getenv(envSSHKey); file != "" && cfg.Kind() == remote.SFTP {
		b, err := readSmallFile(file, 64<<10)
		if err != nil {
			return sec, err
		}
		sec.PrivateKey = string(b)
		sec.KeyPassphrase = os.Getenv(envSSHPassphrase)
		return sec, nil
	}
	sec.Password = os.Getenv(envTargetPassword)
	if sec.Password == "" && cfg.Kind() == remote.S3 {
		sec.Password = os.Getenv("AWS_SECRET_ACCESS_KEY")
	}
	if sec.Password != "" || cfg.User == "" {
		return sec, nil // anonymous FTP and open WebDAV servers need none
	}
	what := "Password for " + cfg.User + "@" + cfg.Host + ": "
	if cfg.Kind() == remote.S3 {
		what = "Secret key for " + cfg.User + ": "
	}
	pw, err := terminalPassword(stderr, what)
	if err != nil {
		if errors.Is(err, errNoSecret) {
			return sec, fmt.Errorf("the server needs a password: set %s", envTargetPassword)
		}
		return sec, err
	}
	sec.Password = pw
	return sec, nil
}

// confirm asks a yes or no question on the terminal; without one the
// answer is no.
func confirm(w io.Writer, question string) bool {
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		return false
	}
	fmt.Fprintf(w, "%s [y/N] ", question)
	line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes":
		return true
	}
	return false
}
