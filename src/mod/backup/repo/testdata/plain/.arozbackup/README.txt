This folder holds a backup made by the ArozOS Backup Center.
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
    https://github.com/tobychui/arozos/releases

  arozbackup info <folder>              what this backup is
  arozbackup mirror verify <folder>     check a mirror for damage
  arozbackup recycle list <folder>      runs that replaced or removed files
  arozbackup recycle restore <folder> <run> -to <empty folder>
                                        copy those files out again

The format is documented in src/mod/backup/FORMAT.md of the ArozOS source.
