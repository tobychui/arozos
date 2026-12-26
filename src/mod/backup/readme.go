package backup

import (
	"context"
	"strings"

	"imuslab.com/arozos/mod/backup/backend"
)

// ReadmeName is the help file every backup location holds (FORMAT.md 3.2).
const ReadmeName = MetaDir + "/README.txt"

// ProjectURL is where the arozbackup command can be downloaded: it ships
// with every ArozOS release.
const ProjectURL = "https://github.com/tobychui/arozos/releases"

// ReadmeText is the content of README.txt, for a person who finds the
// folder years later and has none of the programs that wrote it.
const ReadmeText = `This folder holds a backup made by the ArozOS Backup Center.
Please do not change or delete anything in it.

WHAT IS HERE
  manifest.json says which kind of backup this is ("kind"):

  mirror      Your files are the ordinary files and folders next to this
              .arozbackup folder. Copy them back with any file manager; no
              program is needed. Files that a backup run replaced or removed
              are kept for a while in .arozbackup/recycle/, in one folder per
              run named after its date and time (UTC).
  repository  Versioned, deduplicated snapshots. Use the arozbackup command
              below to list and restore them.
  parity      Parity data that can rebuild a failed disk of a disk set.

THE AROZBACKUP COMMAND
  It reads every kind of backup without ArozOS, on Windows, macOS and Linux.
  It comes with every ArozOS release:
    ` + ProjectURL + `

  arozbackup info <folder>              what this backup is
  arozbackup mirror verify <folder>     check a mirror for damage
  arozbackup recycle list <folder>      runs that replaced or removed files
  arozbackup recycle restore <folder> <run> -to <empty folder>
                                        copy those files out again
  arozbackup parity status <folder of each disk of the set>
                                        what a disk set protects; "fix" and
                                        "rebuild" bring files back

The format is documented in src/mod/backup/FORMAT.md of the ArozOS source.
`

// WriteReadme writes README.txt, replacing an older one.
func WriteReadme(ctx context.Context, s backend.Store) error {
	return s.Put(ctx, ReadmeName, strings.NewReader(ReadmeText), int64(len(ReadmeText)))
}
