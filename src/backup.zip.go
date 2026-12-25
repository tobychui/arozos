package main

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"path"
	"strings"
	"time"

	"imuslab.com/arozos/mod/backup/repo"
	"imuslab.com/arozos/mod/backup/repo/pack"
)

/*
	Folders of a snapshot as a zip file

	A zip file is sent while it is made, so nothing can be taken back once
	it is on its way. Every file is therefore read once before it goes in:
	one that is damaged in the backup stays out, and a note in the zip file
	lists what is missing.
*/

const (
	// zipInMemory is the size up to which a file is kept in memory between
	// the check and the zip file. Bigger ones are read twice.
	zipInMemory = 16 << 20
	// zipNoteMax is how many missing files the note names.
	zipNoteMax = 1000
	// zipNoteName is the note, at the top of the zip file.
	zipNoteName = "Missing files.txt"
)

// compressedExt are formats a zip need not compress again.
var compressedExt = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true, ".heic": true,
	".mp3": true, ".m4a": true, ".aac": true, ".ogg": true, ".flac": true, ".opus": true,
	".mp4": true, ".mkv": true, ".mov": true, ".webm": true, ".avi": true,
	".zip": true, ".7z": true, ".rar": true, ".gz": true, ".xz": true, ".zst": true,
	".docx": true, ".xlsx": true, ".pptx": true, ".pdf": true,
}

type snapshotZip struct {
	ctx     context.Context
	rp      *repo.Repository
	zw      *zip.Writer
	missing []string // lines of the note
	count   int      // of files and folders left out
}

// writeSnapshotZip writes a folder of a snapshot to w as a zip file and
// returns how many files and folders are missing in it because they are
// damaged in the backup. After an error the zip file is not complete.
func writeSnapshotZip(ctx context.Context, w io.Writer, rp *repo.Repository, s *repo.Snapshot, dir string) (int, error) {
	n, err := rp.Lookup(ctx, s, dir)
	if err != nil {
		return 0, err
	}
	if n.Type != repo.TypeDir {
		return 0, fmt.Errorf("%s is not a folder", dir)
	}
	z := &snapshotZip{ctx: ctx, rp: rp, zw: zip.NewWriter(w)}
	top := map[string]bool{}
	if err := z.folder("", *n.Subtree, top); err != nil {
		return z.count, err
	}
	if z.count > 0 {
		if err := z.note(s.Time, top); err != nil {
			return z.count, err
		}
	}
	return z.count, z.zw.Close()
}

func (z *snapshotZip) miss(name string, err error) {
	z.count++
	if len(z.missing) < zipNoteMax {
		z.missing = append(z.missing, name+": "+err.Error())
	}
}

// folder adds what is in a folder; names, when not nil, gets its names in
// lower case.
func (z *snapshotZip) folder(dir string, id pack.ID, names map[string]bool) error {
	t, err := z.rp.LoadTree(z.ctx, id)
	if z.ctx.Err() != nil {
		return z.ctx.Err()
	}
	if err != nil {
		z.miss(dir+"/", err)
		return nil
	}
	for i := range t.Nodes {
		if err := z.ctx.Err(); err != nil {
			return err
		}
		n := &t.Nodes[i]
		if names != nil {
			names[strings.ToLower(n.Name)] = true
		}
		name := path.Join(dir, n.Name)
		switch n.Type {
		case repo.TypeDir:
			if _, err := z.zw.CreateHeader(&zip.FileHeader{Name: name + "/", Modified: n.ModTime}); err != nil {
				return err
			}
			if err := z.folder(name, *n.Subtree, nil); err != nil {
				return err
			}
		case repo.TypeFile:
			if err := z.file(name, n); err != nil {
				return err
			}
		}
	}
	return nil
}

func (z *snapshotZip) file(name string, n *repo.Node) error {
	var buf bytes.Buffer
	check := io.Discard
	if n.Size <= zipInMemory {
		check = &buf
	}
	if _, err := z.rp.WriteFile(z.ctx, n, check); err != nil {
		if z.ctx.Err() != nil {
			return z.ctx.Err()
		}
		z.miss(name, err)
		return nil
	}
	method := zip.Deflate
	if compressedExt[strings.ToLower(path.Ext(n.Name))] {
		method = zip.Store
	}
	fw, err := z.zw.CreateHeader(&zip.FileHeader{Name: name, Modified: n.ModTime, Method: method})
	if err != nil {
		return err
	}
	if n.Size <= zipInMemory {
		_, err = buf.WriteTo(fw)
	} else {
		_, err = z.rp.WriteFile(z.ctx, n, fw)
	}
	return err
}

// note adds the list of what is missing.
func (z *snapshotZip) note(taken time.Time, top map[string]bool) error {
	name := zipNoteName
	for i := 2; top[strings.ToLower(name)]; i++ {
		name = fmt.Sprintf("Missing files (%d).txt", i)
	}
	fw, err := z.zw.CreateHeader(&zip.FileHeader{Name: name, Modified: time.Now(), Method: zip.Deflate})
	if err != nil {
		return err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "These files and folders of the snapshot of %s are damaged in the backup,\r\n", taken.Local().Format("2006-01-02 15:04"))
	b.WriteString("so they are not in this ZIP file. Everything else is here and was checked.\r\n")
	b.WriteString("Repair the backup in Backup Center, or take them from another snapshot.\r\n\r\n")
	for _, line := range z.missing {
		b.WriteString(strings.NewReplacer("\r", " ", "\n", " ").Replace(line) + "\r\n")
	}
	if more := z.count - len(z.missing); more > 0 {
		fmt.Fprintf(&b, "and %d more\r\n", more)
	}
	_, err = io.WriteString(fw, b.String())
	return err
}
