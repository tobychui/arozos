package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"text/tabwriter"

	"imuslab.com/arozos/mod/backup"
	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/crypto"
)

func keyUsage(w io.Writer) {
	fmt.Fprint(w, `Usage:
  arozbackup key list <location>
  arozbackup key passwd [options] <location>
  arozbackup key recovery [options] -out <file> <location>

Manages the keys of an encrypted versioned backup.

  list      shows the key files: one for the passphrase, one for the
            recovery kit
  passwd    sets a new passphrase; the old one stops working
  recovery  writes a new recovery kit to a file; the old kit stops working

passwd and recovery write to the backup. ArozOS keeps its own copy of the
passphrase for scheduled runs: while the server is still there, change the
passphrase in Backup Center instead, or its runs will stop.
`)
}

func cmdKey(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		keyUsage(stderr)
		return exitUsage
	}
	switch args[0] {
	case "-h", "-help", "--help", "help":
		keyUsage(stdout)
		return exitOK
	case "list":
		return cmdKeyList(ctx, args[1:], stdout, stderr)
	case "passwd":
		return cmdKeyPasswd(ctx, args[1:], stdout, stderr)
	case "recovery":
		return cmdKeyRecovery(ctx, args[1:], stdout, stderr)
	}
	fmt.Fprintf(stderr, "arozbackup key: unknown command %q\n\n", args[0])
	keyUsage(stderr)
	return exitUsage
}

func cmdKeyList(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("key list", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the keys as JSON")
	fs.Usage = func() { keyUsage(stderr); fs.PrintDefaults() }
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 {
		fs.Usage()
		return exitUsage
	}
	tree, err := openLocation(ctx, pos[0], stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	r, err := openRepoIn(ctx, tree, pos[0], nil, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	if !r.Encrypted() {
		fmt.Fprintln(stdout, "This backup is not encrypted: it has no keys.")
		return exitOK
	}
	keys, err := r.Keys(ctx)
	if err != nil {
		return fail(stderr, err)
	}
	if *asJSON {
		if err := printJSON(stdout, keys); err != nil {
			return fail(stderr, err)
		}
		return exitOK
	}
	tw := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tKind\tCreated")
	for _, k := range keys {
		kind := "passphrase"
		if k.Kind == crypto.KindRecovery {
			kind = "recovery kit"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\n", k.ID[:8], kind, stamp(k.Created))
	}
	tw.Flush()
	return exitOK
}

// openKeyRepo opens a location writable and unlocks its repository.
func openKeyRepo(ctx context.Context, location string, sf *secretFlags, stderr io.Writer) (*keyRepo, error) {
	tree, err := openWritable(ctx, location, stderr)
	if err != nil {
		return nil, err
	}
	r, err := openRepoIn(ctx, tree, location, sf, stderr)
	if err != nil {
		tree.Close()
		return nil, err
	}
	if !r.Encrypted() {
		tree.Close()
		return nil, errors.New("this backup is not encrypted: it has no keys")
	}
	return &keyRepo{r, tree}, nil
}

type keyRepo struct {
	r    *repo.Repository
	tree io.Closer
}

func cmdKeyPasswd(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("key passwd", flag.ContinueOnError)
	fs.SetOutput(stderr)
	newFile := fs.String("new-password-file", "", "read the new passphrase from the first line of this `file` instead of asking")
	sf := addSecretFlags(fs)
	fs.Usage = func() { keyUsage(stderr); fs.PrintDefaults() }
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 {
		fs.Usage()
		return exitUsage
	}
	kr, err := openKeyRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer kr.tree.Close()
	var pass string
	if *newFile != "" {
		b, err := readSmallFile(*newFile, 4096)
		if err != nil {
			return fail(stderr, err)
		}
		pass = firstLine(b)
	} else {
		p1, err := promptPassword(stderr, "New passphrase: ")
		if err != nil {
			return fail(stderr, err)
		}
		p2, err := promptPassword(stderr, "New passphrase again: ")
		if err != nil {
			return fail(stderr, err)
		}
		if p1 != p2 {
			return fail(stderr, errors.New("the two passphrases differ; nothing was changed"))
		}
		pass = p1
	}
	if err := crypto.CheckPassphrase(pass); err != nil {
		return fail(stderr, err)
	}
	if err := kr.r.ChangePassphrase(ctx, &backup.Options{}, pass, crypto.DefaultArgon2); err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintln(stdout, "The passphrase was changed. The recovery kit still works.")
	fmt.Fprintln(stdout, "If ArozOS still runs this backup, enter the new passphrase in Backup Center.")
	return exitOK
}

func cmdKeyRecovery(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("key recovery", flag.ContinueOnError)
	fs.SetOutput(stderr)
	out := fs.String("out", "", "write the new recovery kit to this `file`, which must not exist")
	sf := addSecretFlags(fs)
	fs.Usage = func() { keyUsage(stderr); fs.PrintDefaults() }
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 || *out == "" {
		fs.Usage()
		return exitUsage
	}
	f, err := os.OpenFile(*out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fail(stderr, fmt.Errorf("%s exists: give a new file name", *out))
		}
		return fail(stderr, err)
	}
	kr, err := openKeyRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		f.Close()
		os.Remove(*out)
		return fail(stderr, err)
	}
	defer kr.tree.Close()
	_, kit, err := kr.r.NewRecoveryKit(ctx, &backup.Options{})
	if err != nil {
		f.Close()
		os.Remove(*out)
		return fail(stderr, err)
	}
	if _, err := io.WriteString(f, kit); err != nil {
		f.Close()
		return fail(stderr, fmt.Errorf("the new kit could not be saved, and the old one no longer works: %w; run this command again", err))
	}
	if err := f.Close(); err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stdout, "A new recovery kit was saved to %s. The old kit no longer works.\n", *out)
	fmt.Fprintln(stdout, "Keep it somewhere other than the backup and the server: it unlocks the backup on its own.")
	return exitOK
}
