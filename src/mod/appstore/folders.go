package appstore

import (
	"errors"
	"os"
	"path/filepath"
)

/*
	folders.go

	The folders apps keep their data in: creating them for the right user, and
	deleting those of an app that is uninstalled together with its data.
*/

// defaultUser is the first normal user of most Linux systems, and the one store
// apps are written for
const defaultUser = 1000

// appUser returns the user and group that apps work as: the user ArozOS runs
// as, or for a server run by root, the owner of the data folder or of the
// closest folder above it that exists. Never root
func appUser(dataDir string) (int, int) {
	userID, groupID := os.Getuid(), os.Getgid()
	for folder := dataDir; userID == 0; folder = filepath.Dir(folder) {
		if owner, group, ok := folderOwner(folder); ok {
			userID, groupID = owner, group
			break
		}
		if folder == filepath.Dir(folder) {
			break
		}
	}
	if userID <= 0 {
		return defaultUser, defaultUser
	}
	if groupID <= 0 {
		groupID = userID
	}
	return userID, groupID
}

// makeFolder creates a folder and the missing ones above it and hands the new
// ones to a user. It returns what it created, the topmost first
func makeFolder(folder string, userID int, groupID int) ([]string, error) {
	missing := []string{}
	for current := filepath.Clean(folder); ; current = filepath.Dir(current) {
		info, err := os.Stat(current)
		if err == nil && !info.IsDir() {
			return nil, errors.New(current + " is a file")
		}
		if err == nil || current == filepath.Dir(current) {
			break
		}
		if !os.IsNotExist(err) {
			return nil, err
		}
		missing = append([]string{current}, missing...)
	}
	created := []string{}
	for _, current := range missing {
		if err := os.Mkdir(current, 0755); err != nil && !os.IsExist(err) {
			return created, err
		}
		created = append(created, current)
		//Only root can do this; otherwise the folder belongs to the user ArozOS
		//runs as, which is also the one the apps get
		os.Chown(current, userID, groupID)
	}
	return created, nil
}

// removeEmpty deletes folders that are still empty, the last created one first
func removeEmpty(folders []string) {
	for i := len(folders) - 1; i >= 0; i-- {
		os.Remove(folders[i]) //Refuses a folder with something in it
	}
}

// ownFolders returns the folders below AppData that only this app uses
func (m *Manager) ownFolders(name string, dataDir string) []string {
	p := m.openStack(name)
	if p == nil || dataDir == "" {
		return []string{}
	}
	base := filepath.Join(dataDir, appDataFolder)
	results := []string{}
	seen := map[string]bool{}
	for _, mount := range p.mounts() {
		own := ownFolder(dataDir, unescapeDollar(mount.source))
		if own == "" || seen[own] {
			continue
		}
		seen[own] = true
		if folder := filepath.Join(base, own); !m.usedByOthers(name, folder) {
			results = append(results, folder)
		}
	}
	return results
}

// usedByOthers reports whether another stack uses a folder or something in it. A
// stack that uses all of the data folder, like a file manager, does not count
func (m *Manager) usedByOthers(name string, folder string) bool {
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return true
	}
	for _, stack := range stacks {
		if stack == name {
			continue
		}
		p := m.openStack(stack)
		if p == nil {
			continue
		}
		for _, source := range p.hostFolders() {
			if within(folder, source) {
				return true
			}
		}
	}
	return false
}

// sharedVolumes names the volumes of a stack that another stack uses as well.
// Uninstalling with the data would delete them under the other stack's feet
func (m *Manager) sharedVolumes(name string) []string {
	p := m.openStack(name)
	if p == nil {
		return []string{}
	}
	own := p.ownVolumes(name)
	stacks, err := m.opts.Engine.Stacks()
	if err != nil {
		return own //Nobody can tell, so all are kept
	}
	used := map[string]bool{}
	for _, stack := range stacks {
		if other := m.openStack(stack); stack != name && other != nil {
			for _, volume := range other.volumes(stack) {
				used[volume.name] = true
			}
		}
	}
	results := []string{}
	for _, volume := range own {
		if used[volume] {
			results = append(results, volume)
		}
	}
	return results
}

// removeFolders deletes the folders of an app
func removeFolders(folders []string, dataDir string) error {
	base := filepath.Join(dataDir, appDataFolder)
	var failed error
	for _, folder := range folders {
		//Exactly one level below AppData, whatever the caller thinks
		if dataDir == "" || filepath.Dir(filepath.Clean(folder)) != filepath.Clean(base) {
			return errors.New("not the folder of an app: " + folder)
		}
		if err := os.RemoveAll(folder); err != nil {
			failed = err
		}
	}
	return failed
}
