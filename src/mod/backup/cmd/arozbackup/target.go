package main

import (
	"fmt"
	"os"
	"strings"

	"imuslab.com/arozos/mod/backup/backend"
	"imuslab.com/arozos/mod/backup/backend/local"
)

// remoteSchemes are the location types later versions will open directly.
var remoteSchemes = map[string]string{
	"sftp":    "SFTP",
	"s3":      "S3",
	"webdav":  "WebDAV",
	"webdavs": "WebDAV",
	"smb":     "SMB",
	"ftp":     "FTP",
	"ftps":    "FTP",
}

// openLocation opens a backup location read-only.
func openLocation(spec string) (backend.Tree, error) {
	if spec == "" {
		return nil, fmt.Errorf("no location given")
	}
	if i := strings.Index(spec, "://"); i > 0 {
		scheme := strings.ToLower(spec[:i])
		if name, ok := remoteSchemes[scheme]; ok {
			return nil, fmt.Errorf("%s locations are not supported by this version yet: copy the backup folder to this machine, or mount it, and give its path", name)
		}
		return nil, fmt.Errorf("unknown location type %q: give a folder path", scheme)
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
	tree, err := local.Open(spec)
	if err != nil {
		return nil, err
	}
	return backend.ReadOnlyTree(tree), nil
}
