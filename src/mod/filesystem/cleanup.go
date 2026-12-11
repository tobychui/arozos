package filesystem

import (
	"errors"
	"path"
	"strings"
)

/*
	Cleaning ArozOS data off a drive

	ArozOS keeps two kinds of hidden folders on every drive it uses:

		/.trash      the trash bin, one per drive root (one per user home on a
		             drive with the "user" hierarchy)
		.metadata    one next to the files it describes, in any folder:
		             thumbnails (.cache), version history (.localver), upload
		             chunks (.upload), storyboards, SMB streams, custom icons

	Before a drive is taken away to another computer an admin may want them
	gone. CleanArozData walks the drive through its own abstraction, by virtual
	path, so local disks and network drives are handled alike. Symbolic links
	are never followed: a ReadDir entry for one is not a directory.
*/

const (
	TrashFolderName    = ".trash"
	MetadataFolderName = ".metadata"
)

// What CleanArozData removed
type CleanupResult struct {
	TrashFolders    int `json:"trashFolders"`
	MetadataFolders int `json:"metadataFolders"`
	Failed          int `json:"failed"`
}

var (
	ErrCleanupReadOnly = errors.New("the drive is read only")
	ErrCleanupClosed   = errors.New("the drive is not running")
)

// The name used to find where a "user" hierarchy keeps the homes. It is never created.
const cleanupHomeProbe = "aroz-cleanup-probe"

/*
CleanArozData empties the trash bin of the drive and, with includeMetadata,
also removes every .metadata folder on it.

It goes on after a folder fails to be removed and reports the first error
together with the count of failures, so one locked file does not leave the
rest behind.
*/
func (fsh *FileSystemHandler) CleanArozData(includeMetadata bool) (CleanupResult, error) {
	result := CleanupResult{}
	if fsh == nil || fsh.FileSystemAbstraction == nil || fsh.Closed {
		return result, ErrCleanupClosed
	}
	if fsh.ReadOnly {
		return result, ErrCleanupReadOnly
	}

	homes, err := fsh.cleanupHomes()
	if err != nil {
		return result, err
	}

	var firstErr error
	fail := func(err error) {
		result.Failed++
		if firstErr == nil {
			firstErr = err
		}
	}

	fshAbs := fsh.FileSystemAbstraction
	for _, home := range homes {
		trashPath, err := fshAbs.VirtualPathToRealPath("/"+TrashFolderName, home)
		if err != nil {
			fail(err)
			continue
		}
		if fshAbs.FileExists(trashPath) {
			if err := fshAbs.RemoveAll(trashPath); err != nil {
				fail(err)
			} else {
				result.TrashFolders++
			}
		}

		if includeMetadata {
			fsh.removeMetadataUnder(home, "/", &result, fail)
		}
	}

	if firstErr != nil {
		return result, firstErr
	}
	return result, nil
}

/*
The usernames whose homes hold ArozOS data: "" for a public drive, or the
name of every folder in the users folder of a "user" hierarchy drive,
including those of accounts removed since.
*/
func (fsh *FileSystemHandler) cleanupHomes() ([]string, error) {
	if fsh.Hierarchy != "user" {
		return []string{""}, nil
	}

	fshAbs := fsh.FileSystemAbstraction
	probeHome, err := fshAbs.VirtualPathToRealPath("/", cleanupHomeProbe)
	if err != nil {
		return nil, err
	}
	probeHome = strings.TrimRight(probeHome, "/\\")
	if !strings.HasSuffix(probeHome, cleanupHomeProbe) {
		return nil, errors.New("unable to find the user folders of this drive")
	}
	usersFolder := strings.TrimRight(strings.TrimSuffix(probeHome, cleanupHomeProbe), "/\\")
	if usersFolder == "" || !fshAbs.FileExists(usersFolder) {
		//Nobody has used the drive yet
		return []string{}, nil
	}

	entries, err := fshAbs.ReadDir(usersFolder)
	if err != nil {
		return nil, err
	}
	homes := []string{}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
			continue
		}
		homes = append(homes, name)
	}
	return homes, nil
}

// Remove every .metadata folder below subpath, a folder of the given home
func (fsh *FileSystemHandler) removeMetadataUnder(home string, subpath string, result *CleanupResult, fail func(error)) {
	fshAbs := fsh.FileSystemAbstraction
	rpath, err := fshAbs.VirtualPathToRealPath(subpath, home)
	if err != nil {
		fail(err)
		return
	}
	entries, err := fshAbs.ReadDir(rpath)
	if err != nil {
		fail(err)
		return
	}

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		childSubpath := path.Join(subpath, name)
		switch {
		case name == MetadataFolderName:
			childPath, err := fshAbs.VirtualPathToRealPath(childSubpath, home)
			if err != nil {
				fail(err)
				continue
			}
			if err := fshAbs.RemoveAll(childPath); err != nil {
				fail(err)
			} else {
				result.MetadataFolders++
			}
		case name == TrashFolderName && subpath == "/":
			//Emptied above; anything left there failed to go already
			continue
		default:
			fsh.removeMetadataUnder(home, childSubpath, result, fail)
		}
	}
}
